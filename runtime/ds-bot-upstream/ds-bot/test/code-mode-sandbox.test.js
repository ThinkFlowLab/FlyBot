import { describe, it, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  IMAGE_DATA_PLACEHOLDER,
  MAX_HEADER_BYTES,
  PROTOCOL_VERSION,
  SLOT_BYTES,
  createFrameReader,
  encodeFrame,
  liftStringSlots,
  omitImageData,
  restoreStringSlots,
  sanitizeForWire,
} from '../src/host/code-mode/protocol.js'
import {
  ScriptWorkerPool,
  minimalWorkerEnv,
  probePermissionFlag,
} from '../src/host/code-mode/sandbox-host.js'

const DS_BOT_ROOT = resolve(import.meta.dirname, '..')

describe('code-mode protocol', () => {
  it('omits base64 image data without mutating input', () => {
    const original = {
      ok: true,
      nested: [
        { type: 'image', source: { type: 'base64', mediaType: 'image/png', data: 'iVBORw0KGgo=' } },
        { type: 'image', mimeType: 'image/jpeg', data: '/9j/4AAQSkZJRg==' },
        { type: 'text', text: 'keep me' },
      ],
    }
    const cleaned = omitImageData(original)
    assert.equal(cleaned.nested[0].source.data, IMAGE_DATA_PLACEHOLDER)
    assert.equal(cleaned.nested[1].data, IMAGE_DATA_PLACEHOLDER)
    assert.equal(cleaned.nested[2].text, 'keep me')
    assert.equal(original.nested[0].source.data, 'iVBORw0KGgo=')
    assert.equal(original.nested[1].data, '/9j/4AAQSkZJRg==')
  })

  it('sanitizes Errors, undefined props, toJSON, and rejects circular and BigInt', () => {
    const err = new TypeError('bad input')
    const custom = {
      err,
      undef: undefined,
      arr: [1, undefined, NaN, Infinity],
      when: new Date('2026-01-02T03:04:05.000Z'),
      customJson: { toJSON() { return { serialized: true } } },
    }
    const out = sanitizeForWire(custom)
    assert.deepEqual(out, {
      err: { name: 'TypeError', message: 'bad input' },
      arr: [1, null, null, null],
      when: '2026-01-02T03:04:05.000Z',
      customJson: { serialized: true },
    })
    assert.equal('undef' in out, false)

    const circular = { a: 1 }
    circular.self = circular
    assert.throws(() => sanitizeForWire(circular), TypeError)
    assert.throws(() => sanitizeForWire({ n: 42n }), TypeError)
  })

  it('lifts and restores large strings including top-level string and multi-byte UTF-8', () => {
    const topStr = '🚀'.repeat(SLOT_BYTES)
    const liftedTop = liftStringSlots(topStr)
    assert.equal(liftedTop.skeleton, null)
    assert.equal(liftedTop.slots.length, 1)
    assert.deepEqual(liftedTop.slots[0].path, [])
    assert.equal(restoreStringSlots(liftedTop.skeleton, liftedTop.slots, liftedTop.buffers), topStr)

    const bigA = 'A'.repeat(SLOT_BYTES + 123)
    const bigB = '中'.repeat(SLOT_BYTES)
    const payload = { small: 'ok', nested: { a: bigA, list: ['tiny', bigB] } }
    const { skeleton, slots, buffers } = liftStringSlots(payload)
    assert.equal(skeleton.nested.a, null)
    assert.equal(skeleton.nested.list[1], null)
    assert.equal(slots.length, 2)
    assert.deepEqual(restoreStringSlots(skeleton, slots, buffers), payload)
  })

  it('streams framed messages across arbitrary chunk boundaries and rejects malformed frames', () => {
    const big = 'Z'.repeat(SLOT_BYTES * 2)
    const { skeleton, slots, buffers } = liftStringSlots({ msg: big })
    const frame1 = Buffer.concat(encodeFrame({ type: 'text', slotTarget: 'value', value: skeleton, slots }, buffers))
    const frame2 = Buffer.concat(encodeFrame({ type: 'done', hasReturn: true, returnValue: 99 }))
    const combined = Buffer.concat([frame1, frame2])

    const received = []
    const errors = []
    const reader = createFrameReader({
      onFrame: f => received.push(f),
      onError: e => errors.push(e),
    })

    // Feed tiny uneven chunks (3 bytes, 7 bytes, etc.) to exercise every boundary.
    let offset = 0
    let step = 3
    while (offset < combined.length) {
      reader.push(combined.subarray(offset, offset + step))
      offset += step
      step = step === 3 ? 7 : step === 7 ? 1 : 19
    }

    assert.equal(errors.length, 0)
    assert.equal(received.length, 2)
    assert.equal(received[0].value.msg, big)
    assert.equal(received[1].returnValue, 99)

    // Oversized header triggers onError
    const badErrors = []
    const badReader = createFrameReader({
      maxHeaderBytes: 64,
      onFrame: () => {},
      onError: e => badErrors.push(e),
    })
    const oversized = Buffer.alloc(4)
    oversized.writeUInt32LE(MAX_HEADER_BYTES, 0)
    badReader.push(oversized)
    assert.equal(badErrors.length, 1)

    // Malformed JSON triggers onError
    const jsonErrors = []
    const jsonReader = createFrameReader({
      onFrame: () => {},
      onError: e => jsonErrors.push(e),
    })
    const badJson = Buffer.from('{not valid json', 'utf8')
    const lenBuf = Buffer.alloc(4)
    lenBuf.writeUInt32LE(badJson.length, 0)
    jsonReader.push(Buffer.concat([lenBuf, badJson]))
    assert.equal(jsonErrors.length, 1)
  })
})

describe('code-mode sandbox host and worker', () => {
  const pool = new ScriptWorkerPool({ idleTtlMs: 30_000, graceMs: 400 })
  after(() => {
    pool.dispose()
  })

  it('runs top-level await, return, text, console, notify, and timers cleanly', async () => {
    const texts = []
    const notices = []

    const run = pool.run({
      code: `
        text('hello')
        console.log('multi', 123, { ok: true })
        console.warn('warn-msg')
        notify('step 1 done')

        let clearedFired = false
        const t1 = setTimeout(() => { clearedFired = true }, 10)
        clearTimeout(t1)

        const waited = await new Promise(resolve => {
          setTimeout((a, b) => resolve(a + b), 20, 19, 23)
        })
        return { waited, clearedFired }
      `,
      onText: ev => texts.push(ev),
      onNotify: msg => notices.push(msg),
    })

    await run.started
    const res = await run.result
    assert.equal(res.status, 'completed')
    assert.deepEqual(res.returnValue, { waited: 42, clearedFired: false })
    assert.deepEqual(texts, [
      { value: 'hello' },
      { value: 'multi 123 {"ok":true}' },
      { value: 'warn-msg' },
    ])
    assert.deepEqual(notices, ['step 1 done'])
  })

  it('stops execution immediately on exit() and isolates state across pooled runs', async () => {
    const texts = []
    const r1 = pool.run({
      code: `
        globalThis.__leakCheck = 'should-not-persist'
        text('before-exit')
        exit()
        text('after-exit')
      `,
      onText: ev => texts.push(ev.value),
    })
    const res1 = await r1.result
    assert.equal(res1.status, 'exited')
    assert.deepEqual(texts, ['before-exit'])

    // Fresh run should not see any state from previous run
    const r2 = pool.run({
      code: `return { leaked: typeof globalThis.__leakCheck }`,
    })
    const res2 = await r2.result
    assert.equal(res2.status, 'completed')
    assert.deepEqual(res2.returnValue, { leaked: 'undefined' })

    // Second consecutive clean run reuses warm worker cleanly without leaking state
    const r3 = pool.run({
      code: `globalThis.__other = 1; return 7`,
    })
    assert.equal((await r3.result).returnValue, 7)

    const r4 = pool.run({
      code: `return typeof globalThis.__other`,
    })
    assert.equal((await r4.result).returnValue, 'undefined')
  })

  it('enforces inputs Proxy semantics and helpful ReferenceError on missing keys', async () => {
    const run = pool.run({
      code: `
        const supplied = Object.keys(inputs)
        const val = inputs.alpha
        const thenVal = inputs.then
        const toJsonVal = inputs.toJSON
        let missingErr = null
        try {
          void inputs.beta
        } catch (e) {
          missingErr = { isRef: e instanceof ReferenceError, message: e.message }
        }
        return { supplied, val, thenVal, toJsonVal, missingErr }
      `,
      inputs: { alpha: 'hello', count: 3 },
    })

    const res = await run.result
    assert.equal(res.status, 'completed')
    assert.deepEqual(res.returnValue.supplied, ['alpha', 'count'])
    assert.equal(res.returnValue.val, 'hello')
    assert.equal(res.returnValue.thenVal, undefined)
    assert.equal(res.returnValue.toJsonVal, undefined)
    assert.equal(res.returnValue.missingErr.isRef, true)
    assert.match(res.returnValue.missingErr.message, /inputs\.beta was not supplied; supplied inputs: alpha, count/)
  })

  it('supports nested tools namespaces, parallel Promise.all, unknown binding errors, and MAX_INFLIGHT_CALLS refusal', async () => {
    let activeNow = 0
    let maxObserved = 0
    const releaseResolvers = []

    const run = pool.run({
      code: `
        const topKeys = Object.keys(tools)
        const mcpKeys = Object.keys(tools.mcp.demo)

        let unknownErr = null
        try {
          await tools.mcp.demo.missing({})
        } catch (e) {
          unknownErr = { isType: e instanceof TypeError, message: e.message }
        }

        const results = await Promise.all([
          tools.mcp.demo.echo({ n: 1 }),
          tools.mcp.demo.echo({ n: 2 }),
          tools.mcp.demo.echo({ n: 3 }),
        ])
        return { topKeys, mcpKeys, unknownErr, results }
      `,
      bindings: [
        { path: ['mcp', 'demo', 'echo'], toolName: 'mcp__demo__echo' },
      ],
      onToolCall: async ({ toolName, path, input }) => {
        assert.equal(toolName, 'mcp__demo__echo')
        assert.deepEqual(path, ['mcp', 'demo', 'echo'])
        activeNow++
        if (activeNow > maxObserved) maxObserved = activeNow
        if (activeNow < 3) {
          await new Promise(resolve => releaseResolvers.push(resolve))
        } else {
          for (const r of releaseResolvers) r()
        }
        activeNow--
        return { echoed: input.n * 10 }
      },
    })

    const res = await run.result
    assert.equal(res.status, 'completed')
    assert.equal(maxObserved, 3)
    assert.deepEqual(res.returnValue.topKeys, ['mcp'])
    assert.deepEqual(res.returnValue.mcpKeys, ['echo'])
    assert.equal(res.returnValue.unknownErr.isType, true)
    assert.equal(
      res.returnValue.unknownErr.message,
      'Unknown tool binding: tools.mcp.demo.missing. Inspect Object.keys(tools).',
    )
    assert.deepEqual(res.returnValue.results, [{ echoed: 10 }, { echoed: 20 }, { echoed: 30 }])

    // Test synchronous MAX_INFLIGHT_CALLS refusal
    const limitRun = pool.run({
      code: `
        const pending = []
        let syncErr = null
        try {
          for (let i = 0; i < 6; i++) {
            pending.push(tools.hold({ i }))
          }
        } catch (e) {
          syncErr = e.message
        }
        return { started: pending.length, syncErr }
      `,
      bindings: [{ path: ['hold'], toolName: 'hold' }],
      limits: { maxInflightCalls: 4 },
      onToolCall: ({ signal }) => new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
      }),
    })

    const limitRes = await limitRun.result
    assert.equal(limitRes.status, 'completed')
    assert.equal(limitRes.returnValue.started, 4)
    assert.match(limitRes.returnValue.syncErr, /Too many concurrent tool calls/)
  })

  it('transfers > 64 KiB strings via binary slots in both Host->Guest and Guest->Host directions', async () => {
    const bigInput = 'H'.repeat(70 * 1024) + '🎯'
    const bigToolResp = 'R'.repeat(72 * 1024) + '✨'
    const bigTextOut = 'T'.repeat(68 * 1024) + '🔥'
    const receivedTexts = []
    let sawToolInputLen = 0

    const run = pool.run({
      code: `
        const fromInput = inputs.payload
        const res = await tools.roundtrip({ data: fromInput })
        text(${JSON.stringify(bigTextOut)})
        return { inputLen: fromInput.length, toolEcho: res.big }
      `,
      inputs: { payload: bigInput },
      bindings: [{ path: ['roundtrip'], toolName: 'roundtrip' }],
      onToolCall: async ({ input }) => {
        sawToolInputLen = input.data.length
        assert.equal(input.data, bigInput)
        return { big: bigToolResp }
      },
      onText: ev => receivedTexts.push(ev.value),
    })

    const res = await run.result
    assert.equal(res.status, 'completed')
    assert.equal(sawToolInputLen, bigInput.length)
    assert.equal(res.returnValue.inputLen, bigInput.length)
    assert.equal(res.returnValue.toolEcho, bigToolResp)
    assert.equal(receivedTexts[0], bigTextOut)
  })

  it('marks executeResults in WeakSet, omits image data in text(), and validates image()', async () => {
    const texts = []
    const images = []
    const sampleBase64 = Buffer.from('fake-png-bytes').toString('base64')
    const dataUri = `data:image/png;base64,${sampleBase64}`

    const run = pool.run({
      code: `
        const execOut = await tools.bash({ cmd: 'echo hi' })
        text(execOut)
        text({ wrapped: execOut })

        const imgBlock = {
          type: 'image',
          source: { type: 'base64', mediaType: 'image/png', data: ${JSON.stringify(sampleBase64)} },
        }
        text(imgBlock)
        image(imgBlock)
        image(${JSON.stringify(dataUri)})

        const rejected = []
        for (const bad of [
          'https://example.com/a.png',
          '/tmp/a.png',
          ${JSON.stringify(sampleBase64)},
          { type: 'image', source: { type: 'base64', mediaType: 'image/png', data: ${JSON.stringify(IMAGE_DATA_PLACEHOLDER)} } },
        ]) {
          try {
            image(bad)
            rejected.push(false)
          } catch (e) {
            rejected.push(e instanceof TypeError)
          }
        }
        return { rejected }
      `,
      bindings: [{ path: ['bash'], toolName: 'bash' }],
      onToolCall: async () => ({
        value: { stdout: 'hi\n', exitCode: 0 },
        isExecuteResult: true,
      }),
      onText: ev => texts.push(ev),
      onImage: img => images.push(img),
    })

    const res = await run.result
    assert.equal(res.status, 'completed')
    assert.deepEqual(res.returnValue.rejected, [true, true, true, true])

    assert.equal(texts[0].render, 'execute')
    assert.deepEqual(texts[0].value, { stdout: 'hi\n', exitCode: 0 })
    assert.equal(texts[1].render, undefined)
    assert.equal(texts[2].value.source.data, IMAGE_DATA_PLACEHOLDER)

    assert.equal(images.length, 2)
    assert.deepEqual(images[0], {
      type: 'image',
      source: { type: 'base64', mediaType: 'image/png', data: sampleBase64 },
    })
    assert.deepEqual(images[1], images[0])
  })

  it('enforces security isolation, strips secrets in minimalWorkerEnv, and blocks fs reads outside package root', async () => {
    const filtered = minimalWorkerEnv({
      TZ: 'UTC',
      LANG: 'en_US.UTF-8',
      LC_ALL: 'C',
      TMPDIR: '/tmp',
      DSH_SECRET_TEST: 'super-secret',
      OPENAI_API_KEY: 'sk-12345',
      PATH: '/usr/bin',
      HOME: '/home/user',
    })
    assert.deepEqual(filtered, {
      TZ: 'UTC',
      LANG: 'en_US.UTF-8',
      LC_ALL: 'C',
      TMPDIR: '/tmp',
    })

    const run = pool.run({
      code: `
        const absent = {
          process: typeof process,
          fs: typeof fs,
          fetch: typeof fetch,
          Bun: typeof Bun,
          Deno: typeof Deno,
          WebAssembly: typeof WebAssembly,
          SharedArrayBuffer: typeof SharedArrayBuffer,
        }
        let reqErr = null
        try {
          require('node:fs')
        } catch (e) {
          reqErr = { isType: e instanceof TypeError, message: e.message }
        }
        return { absent, reqErr }
      `,
    })

    const res = await run.result
    assert.equal(res.status, 'completed')
    assert.deepEqual(res.returnValue.absent, {
      process: 'undefined',
      fs: 'undefined',
      fetch: 'undefined',
      Bun: 'undefined',
      Deno: 'undefined',
      WebAssembly: 'undefined',
      SharedArrayBuffer: 'undefined',
    })
    assert.equal(res.returnValue.reqErr.isType, true)
    assert.equal(
      res.returnValue.reqErr.message,
      'require is not available inside a Script; use tools and inputs.',
    )

    if (probePermissionFlag()) {
      const outsideDir = mkdtempSync(join(tmpdir(), 'ds-bot-perm-test-'))
      const outsideFile = join(outsideDir, 'secret.txt')
      writeFileSync(outsideFile, 'top-secret')
      try {
        const probe = spawnSync(
          process.execPath,
          [
            '--permission',
            `--allow-fs-read=${DS_BOT_ROOT}`,
            '-e',
            `import('node:fs').then(fs => fs.readFileSync(${JSON.stringify(outsideFile)}, 'utf8'))`,
          ],
          { env: minimalWorkerEnv(), encoding: 'utf8' },
        )
        assert.notEqual(probe.status, 0)
        assert.match(probe.stderr, /ERR_ACCESS_DENIED/)
      } finally {
        rmSync(outsideDir, { recursive: true, force: true })
      }
    }
  })

  it('interrupts infinite loop quickly via AbortSignal without hanging', async () => {
    const controller = new AbortController()
    const run = pool.run({
      code: `while (true) {}`,
      signal: controller.signal,
    })

    await run.started
    const start = Date.now()
    controller.abort()
    const res = await run.result
    const elapsed = Date.now() - start

    assert.equal(res.status, 'cancelled')
    assert.ok(elapsed < 1000, `Expected cancellation in < 1000ms, took ${elapsed}ms`)
  })

  it('enforces heapBytes memory limit cleanly with origin: memory', async () => {
    const run = pool.run({
      code: `
        const chunks = []
        for (let i = 0; i < 100000; i++) {
          chunks.push(String(i).padEnd(2000, 'x'))
        }
        return chunks.length
      `,
      limits: { heapBytes: 2 * 1024 * 1024 },
    })

    const res = await run.result
    assert.equal(res.status, 'failed')
    assert.equal(res.error.origin, 'memory')

    // Host pool remains healthy after OOM worker is destroyed
    const followUp = pool.run({ code: `return 'alive'` })
    const ok = await followUp.result
    assert.equal(ok.status, 'completed')
    assert.equal(ok.returnValue, 'alive')
  })

  it('attributes 1-based line/column, settled tool, and toolUseId on uncaught errors', async () => {
    // 1. Sync throw on exact line 3
    const syncRun = pool.run({
      scriptOrigin: 'calc.js',
      code: [
        'const a = 1',
        'const b = 2',
        '  throw new Error("sync boom")',
      ].join('\n'),
    })
    const syncRes = await syncRun.result
    assert.equal(syncRes.status, 'failed')
    assert.equal(syncRes.error.origin, 'program')
    assert.match(syncRes.error.message, /sync boom/)
    assert.equal(syncRes.error.position.line, 3)
    assert.ok(syncRes.error.position.column >= 1)
    assert.equal(syncRes.error.toolUseId, undefined)

    // 2. Uncaught tool rejection attributes line, settled label + ordinal, and toolUseId
    let failingCallId = null
    const toolRun = pool.run({
      scriptOrigin: 'workflow.js',
      code: [
        'await tools.ok({})',
        'const x = 1',
        'await tools.broken({ why: "nope" })',
      ].join('\n'),
      bindings: [
        { path: ['ok'], toolName: 'ok' },
        { path: ['broken'], toolName: 'broken' },
      ],
      onToolCall: async ({ id, toolName }) => {
        if (toolName === 'ok') return { fine: true }
        failingCallId = id
        throw new Error('upstream failed')
      },
    })

    const toolRes = await toolRun.result
    assert.equal(toolRes.status, 'failed')
    assert.equal(toolRes.error.origin, 'program')
    assert.equal(toolRes.error.message, 'tools.broken: upstream failed')
    assert.equal(toolRes.error.position.line, 3)
    assert.ok(toolRes.error.position.column >= 1)
    assert.deepEqual(toolRes.error.settled, { label: 'tools.broken', ordinal: 2 })
    assert.equal(toolRes.error.toolUseId, failingCallId)
    assert.equal(PROTOCOL_VERSION, 1)
  })

  it('hides host bridge callbacks from globalThis, resists try/catch around exit(), enforces maxInflightInputBytes, and aborts in-flight host tools', async () => {
    // 1. No raw bridge globals exposed, setInterval + clearInterval works, circular/BigInt rejected cleanly
    const checkRun = pool.run({
      code: `
        const leakNames = Object.getOwnPropertyNames(globalThis).filter(n => n.includes('dsb') || n.includes('bridge'))
        let ticks = 0
        await new Promise(resolve => {
          const id = setInterval(() => {
            ticks++
            if (ticks >= 2) {
              clearInterval(id)
              resolve()
            }
          }, 10)
        })
        let circErr = false
        try {
          const c = {}
          c.self = c
          text(c)
        } catch (e) {
          circErr = e instanceof TypeError
        }
        let emptyNotifyErr = false
        try {
          notify('   ')
        } catch (e) {
          emptyNotifyErr = e instanceof TypeError
        }
        return { leakNames, ticks, circErr, emptyNotifyErr }
      `,
    })
    const checkRes = await checkRun.result
    assert.equal(checkRes.status, 'completed')
    assert.deepEqual(checkRes.returnValue, {
      leakNames: [],
      ticks: 2,
      circErr: true,
      emptyNotifyErr: true,
    })

    // 2. exit() inside try/catch still terminates immediately without running trailing code
    const exitTexts = []
    const exitRun = pool.run({
      code: `
        text('one')
        try { exit() } catch {}
        text('two')
      `,
      onText: ev => exitTexts.push(ev.value),
    })
    const exitRes = await exitRun.result
    assert.equal(exitRes.status, 'exited')
    assert.deepEqual(exitTexts, ['one'])

    // 3. maxInflightInputBytes synchronous refusal
    const bytesRun = pool.run({
      code: `
        let errMsg = null
        try {
          tools.send({ data: 'x'.repeat(2048) })
        } catch (e) {
          errMsg = e.message
        }
        return errMsg
      `,
      bindings: [{ path: ['send'], toolName: 'send' }],
      limits: { maxInflightInputBytes: 512 },
      onToolCall: async () => ({ ok: true }),
    })
    const bytesRes = await bytesRun.result
    assert.equal(bytesRes.status, 'completed')
    assert.match(bytesRes.returnValue, /In-flight tool input size/)

    // 4. Aborting while awaiting a host tool propagates abort to host tool signal and cancels immediately
    const ac = new AbortController()
    let hostToolAborted = false
    const waitRun = pool.run({
      code: `await tools.slow({})`,
      bindings: [{ path: ['slow'], toolName: 'slow' }],
      signal: ac.signal,
      onToolCall: ({ signal }) => new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => {
          hostToolAborted = true
          reject(new Error('host aborted'))
        }, { once: true })
        setTimeout(() => ac.abort(), 20)
      }),
    })
    const waitRes = await waitRun.result
    assert.equal(waitRes.status, 'cancelled')
    assert.equal(hostToolAborted, true)
  })

  it('disposes partial QuickJS handles cleanly on OOM in configHandle, toGuestHandle, and dry-run without crashing', async () => {
    // 1. Oversized inputs exceeding heapBytes during configHandle construction
    const inputsOom = await pool.run({
      code: `return inputs.big.length`,
      inputs: { big: 'x'.repeat(4 * 1024 * 1024) },
      limits: { heapBytes: 2 * 1024 * 1024 },
    }).result
    assert.equal(inputsOom.status, 'failed')
    assert.equal(inputsOom.error.origin, 'memory')
    assert.doesNotMatch(inputsOom.error.message, /crashed/i)

    // 2. Oversized nested array tool_result exceeding heapBytes during toGuestHandle
    const arrayOom = await pool.run({
      code: `const res = await tools.big(); return res.length`,
      bindings: [{ path: ['big'], toolName: 'big' }],
      limits: { heapBytes: 2 * 1024 * 1024 },
      onToolCall: async () => ({
        value: Array.from({ length: 80 }, (_, i) => `${i}:${'y'.repeat(64 * 1024)}`),
        isExecuteResult: false,
      }),
    }).result
    assert.equal(arrayOom.status, 'failed')
    assert.equal(arrayOom.error.origin, 'memory')
    assert.doesNotMatch(arrayOom.error.message, /crashed/i)

    // 3. Oversized object tool_result exceeding heapBytes during toGuestHandle
    const bigObj = {}
    for (let i = 0; i < 40_000; i++) bigObj[`key_${i}`] = `val_${i}`
    const objOom = await pool.run({
      code: `const res = await tools.bigObj(); return Object.keys(res).length`,
      bindings: [{ path: ['bigObj'], toolName: 'bigObj' }],
      limits: { heapBytes: 1024 * 1024 },
      onToolCall: async () => ({ value: bigObj, isExecuteResult: false }),
    }).result
    assert.equal(objOom.status, 'failed')
    assert.equal(objOom.error.origin, 'memory')
    assert.doesNotMatch(objOom.error.message, /crashed/i)

    // 4. Dry-run oversized inputs returns clean reason: 'memory' instead of crashing worker
    const dryOom = await pool.runDryRun({
      code: `await tools.big({ x: inputs.big })`,
      inputs: { big: 'z'.repeat(4 * 1024 * 1024) },
      bindings: [{ path: ['big'], toolName: 'big' }],
      limits: { heapBytes: 2 * 1024 * 1024 },
    })
    assert.equal(dryOom.ok, false)
    assert.equal(dryOom.truncated, true)
    assert.equal(dryOom.reason, 'memory')

    // 5. Pool remains healthy after all OOM runs
    const healthy = await pool.run({ code: `return 'still-healthy'` }).result
    assert.equal(healthy.status, 'completed')
    assert.equal(healthy.returnValue, 'still-healthy')
  })

  it('enforces bounded per-step cpuMs on sync and microtask loops without killing long async tool I/O', async () => {
    // 1. Synchronous infinite loop terminates cleanly at cpuMs
    const syncSpin = await pool.run({
      code: `while (true) {}`,
      limits: { cpuMs: 120 },
    }).result
    assert.equal(syncSpin.status, 'failed')
    assert.equal(syncSpin.error.origin, 'interrupted')
    assert.match(syncSpin.error.message, /CPU step limit exceeded/i)

    // 2. Microtask infinite loop terminates cleanly at cpuMs
    const microSpin = await pool.run({
      code: `while (true) { await Promise.resolve() }`,
      limits: { cpuMs: 120 },
    }).result
    assert.equal(microSpin.status, 'failed')
    assert.equal(microSpin.error.origin, 'interrupted')
    assert.match(microSpin.error.message, /CPU step limit exceeded/i)

    // 3. Multiple async tool waits longer than cpuMs succeed because deadline resets per step
    const asyncIo = await pool.run({
      code: `
        const a = await tools.slow({ n: 10 })
        const b = await tools.slow({ n: 32 })
        return a + b
      `,
      bindings: [{ path: ['slow'], toolName: 'slow' }],
      limits: { cpuMs: 100 },
      onToolCall: async ({ input }) => {
        await new Promise(resolve => setTimeout(resolve, 160))
        return { value: input.n, isExecuteResult: false }
      },
    }).result
    assert.equal(asyncIo.status, 'completed')
    assert.equal(asyncIo.returnValue, 42)
  })

  it('aborts the worker and fails the run when onText, onImage, or onNotify throws', async () => {
    const sampleBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='

    const textFail = await pool.run({
      code: `text('boom'); await new Promise(() => {})`,
      onText: () => { throw new Error('text callback cap hit') },
    }).result
    assert.equal(textFail.status, 'failed')
    assert.match(textFail.error.message, /text callback cap hit/)

    const imageFail = await pool.run({
      code: `image('data:image/png;base64,${sampleBase64}'); await new Promise(() => {})`,
      onImage: () => { throw new Error('image callback cap hit') },
    }).result
    assert.equal(imageFail.status, 'failed')
    assert.match(imageFail.error.message, /image callback cap hit/)

    const notifyFail = await pool.run({
      code: `notify('ping'); await new Promise(() => {})`,
      onNotify: () => { throw new Error('notify callback cap hit') },
    }).result
    assert.equal(notifyFail.status, 'failed')
    assert.match(notifyFail.error.message, /notify callback cap hit/)
  })

  it('sets ELECTRON_RUN_AS_NODE=1 in minimalWorkerEnv only when running inside Electron', () => {
    const base = { TZ: 'UTC', SECRET_KEY: 'do-not-leak', ELECTRON_RUN_AS_NODE: '1' }
    const plainNode = minimalWorkerEnv(base, { node: '24.22.2' })
    assert.equal(plainNode.TZ, 'UTC')
    assert.equal(plainNode.SECRET_KEY, undefined)
    assert.equal(plainNode.ELECTRON_RUN_AS_NODE, undefined)

    const electronHost = minimalWorkerEnv({ TZ: 'UTC', SECRET_KEY: 'do-not-leak' }, { node: '24.22.2', electron: '44.7.0' })
    assert.equal(electronHost.TZ, 'UTC')
    assert.equal(electronHost.SECRET_KEY, undefined)
    assert.equal(electronHost.ELECTRON_RUN_AS_NODE, '1')
  })
})

