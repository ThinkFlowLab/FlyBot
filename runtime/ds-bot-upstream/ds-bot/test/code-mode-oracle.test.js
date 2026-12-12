import { describe, it, after } from 'node:test'
import assert from 'node:assert/strict'
import {
  DEFAULT_GLOBAL_HELD_BYTES,
  ScriptWorkerPool,
} from '../src/host/code-mode/sandbox-host.js'
import {
  TAINT_SENTINEL,
  dryRunScript,
} from '../src/host/code-mode/dry-run.js'

const SAMPLE_BINDINGS = [
  { path: ['read'], toolName: 'read', dotPath: 'read' },
  { path: ['write'], toolName: 'write', dotPath: 'write' },
  { path: ['glob'], toolName: 'glob', dotPath: 'glob' },
  { path: ['grep'], toolName: 'grep', dotPath: 'grep' },
  { path: ['apply_patch'], toolName: 'apply_patch', dotPath: 'apply_patch' },
  { path: ['mcp', 'demo', 'query'], toolName: 'mcp__demo__query', dotPath: 'mcp.demo.query' },
]

const SAMPLE_SCHEMAS = new Map([
  ['read', {
    type: 'object',
    required: ['file_path'],
    additionalProperties: false,
    properties: {
      file_path: { type: 'string' },
      offset: { type: 'integer' },
      limit: { type: 'integer' },
      encoding: { type: 'string', enum: ['utf8', 'latin1'] },
    },
  }],
  ['write', {
    type: 'object',
    required: ['file_path', 'content'],
    additionalProperties: false,
    properties: {
      file_path: { type: 'string' },
      content: { type: 'string' },
      mode: { const: 'overwrite' },
      tags: { type: 'array', items: { type: 'string' } },
      meta: {
        type: 'object',
        required: ['author'],
        additionalProperties: false,
        properties: {
          author: { type: 'string' },
          retries: { type: 'number' },
        },
      },
    },
  }],
  ['glob', {
    type: 'object',
    required: ['pattern'],
    properties: {
      pattern: { type: 'string' },
      cwd: { type: 'string' },
    },
  }],
  ['grep', {
    type: 'object',
    required: ['pattern'],
    properties: {
      pattern: { type: 'string' },
      path: { type: 'string' },
    },
  }],
  ['apply_patch', {
    type: 'object',
    required: ['patch'],
    additionalProperties: false,
    properties: {
      patch: { type: 'string' },
    },
  }],
  ['mcp__demo__query', {
    type: 'object',
    required: ['sql'],
    additionalProperties: false,
    properties: {
      sql: { type: 'string' },
      limit: { type: 'integer' },
    },
  }],
])

describe('code-mode dynamic taint-tracking dry-run oracle', () => {
  const pool = new ScriptWorkerPool({ idleTtlMs: 30_000, graceMs: 400 })
  after(() => {
    pool.dispose()
  })

  it('exports TAINT_SENTINEL and catches computed untainted schema errors before execution', async () => {
    assert.equal(TAINT_SENTINEL, '\u0000__DS_TAINT__\u0000')

    // 1. Computed variable type mismatch (impossible for literal-only AST preflight to catch)
    const badType = await dryRunScript({
      workerPool: pool,
      code: `
        const bad = 20 + 22
        await tools.read({ file_path: bad })
      `,
      bindings: SAMPLE_BINDINGS,
      toolSchemas: SAMPLE_SCHEMAS,
    })
    assert.equal(badType.ok, false)
    assert.equal(badType.errors.length, 1)
    assert.match(badType.errors[0].message, /tools\.read property "file_path" expects string, got integer/)
    assert.ok(badType.message.endsWith('\nThe script did not run; no tool was called.'))

    // 2. Enum, const, integer-vs-float, additionalProperties, missing required, and nested array/object errors
    const multiBad = await dryRunScript({
      workerPool: pool,
      code: `
        const enc = 'utf' + '16'
        const lim = 3.5
        const payload = { file_path: 'a.txt', encoding: enc, limit: lim, extraField: true }
        await tools.read(payload)

        const badMode = 'append'
        const meta = { retries: 'two' }
        await tools.write({
          file_path: 'b.txt',
          content: 'hi',
          mode: badMode,
          tags: ['ok', 99],
          meta,
        })
      `,
      bindings: SAMPLE_BINDINGS,
      toolSchemas: SAMPLE_SCHEMAS,
    })
    assert.equal(multiBad.ok, false)
    assert.match(multiBad.message, /encoding.*must be one of/)
    assert.match(multiBad.message, /limit.*expects integer, got number/)
    assert.match(multiBad.message, /does not accept unknown property "extraField"/)
    assert.match(multiBad.message, /mode.*must equal "overwrite"/)
    assert.match(multiBad.message, /tags\.1.*expects string, got integer/)
    assert.match(multiBad.message, /meta.*missing required property "author"/)
    assert.match(multiBad.message, /meta\.retries.*expects number, got string/)
    assert.ok(multiBad.message.endsWith('\nThe script did not run; no tool was called.'))

    // 3. apply_patch bare-string sugar is exempted, but bare number is caught
    const patchOk = await dryRunScript({
      workerPool: pool,
      code: `
        const diff = '*** Begin Patch\\n*** End Patch'
        await tools.apply_patch(diff)
      `,
      bindings: SAMPLE_BINDINGS,
      toolSchemas: SAMPLE_SCHEMAS,
    })
    assert.equal(patchOk.ok, true)
    assert.equal(patchOk.errors.length, 0)

    const patchBad = await dryRunScript({
      workerPool: pool,
      code: `
        const notAString = 123
        await tools.apply_patch(notAString)
      `,
      bindings: SAMPLE_BINDINGS,
      toolSchemas: SAMPLE_SCHEMAS,
    })
    assert.equal(patchBad.ok, false)
    assert.match(patchBad.message, /tools\.apply_patch expects string or object, got number/)
  })

  it('validates calls computed from real inputs.* values (passes when valid, fails when invalid)', async () => {
    const validRes = await dryRunScript({
      workerPool: pool,
      code: `
        const cfg = JSON.parse(inputs.config)
        await tools.read({ file_path: inputs.dir + '/' + cfg.name, limit: cfg.limit })
      `,
      inputs: {
        dir: 'src/host',
        config: JSON.stringify({ name: 'index.js', limit: 50 }),
      },
      bindings: SAMPLE_BINDINGS,
      toolSchemas: SAMPLE_SCHEMAS,
    })
    assert.equal(validRes.ok, true)
    assert.equal(validRes.errors.length, 0)
    assert.equal(validRes.calls.length, 1)
    assert.equal(validRes.calls[0].input.value.file_path, 'src/host/index.js')
    assert.equal(validRes.calls[0].input.value.limit, 50)

    const badTypeRes = await dryRunScript({
      workerPool: pool,
      code: `
        const cfg = JSON.parse(inputs.config)
        await tools.read({ file_path: cfg.path, limit: cfg.limit })
      `,
      inputs: {
        config: JSON.stringify({ path: 'README.md', limit: 'ten' }),
      },
      bindings: SAMPLE_BINDINGS,
      toolSchemas: SAMPLE_SCHEMAS,
    })
    assert.equal(badTypeRes.ok, false)
    assert.match(badTypeRes.message, /tools\.read property "limit" expects integer, got string/)

    const missingReqRes = await dryRunScript({
      workerPool: pool,
      code: `
        const req = JSON.parse(inputs.req)
        await tools.write(req)
      `,
      inputs: {
        req: JSON.stringify({ file_path: 'out.txt' }),
      },
      bindings: SAMPLE_BINDINGS,
      toolSchemas: SAMPLE_SCHEMAS,
    })
    assert.equal(missingReqRes.ok, false)
    assert.match(missingReqRes.message, /tools\.write is missing required property "content"/)
  })

  it('propagates taint cleanly with zero false positives while still validating untainted sibling fields', async () => {
    // 1. Tainted chains across concat, property access, for-of, .map, .filter, .split, .toLowerCase, JSON.parse, Promise.all, and whole-object root taint
    const cleanTainted = await dryRunScript({
      workerPool: pool,
      code: `
        const raw = await tools.read({ file_path: 'config.json' })
        const derivedPath = 'prefix/' + raw
        await tools.read({ file_path: derivedPath })

        const parsed = JSON.parse(raw)
        await tools.read({ file_path: parsed.target.path, offset: parsed.offset - 1 })

        const lowerLine = raw.split('\\n')[0].trim().toLowerCase()
        await tools.write({ file_path: 'out.txt', content: lowerLine })

        const files = await tools.glob({ pattern: '**/*.js' })
        for (const f of files) {
          await tools.read({ file_path: f, limit: 20 })
        }

        const filtered = files.filter(f => f.length > 0)
        const reads = await Promise.all(filtered.map(f => tools.read({ file_path: f })))
        for (let i = 0; i < reads.length; i++) {
          await tools.grep({ pattern: 'TODO', path: reads[i].path })
        }

        // Root argument itself is tainted -> whole call skipped cleanly
        await tools.write(parsed.writeArgs)
      `,
      bindings: SAMPLE_BINDINGS,
      toolSchemas: SAMPLE_SCHEMAS,
    })
    assert.equal(cleanTainted.ok, true, `Expected zero false positives, got: ${cleanTainted.message}`)
    assert.equal(cleanTainted.errors.length, 0)
    assert.ok(cleanTainted.calls.length >= 6)

    // 2. Untainted sibling field in the SAME call as tainted fields IS caught!
    const siblingBad = await dryRunScript({
      workerPool: pool,
      code: `
        const files = await tools.glob({ pattern: '*.ts' })
        for (const f of files) {
          const badLimit = 'not-an-int'
          await tools.read({ file_path: f, limit: badLimit })
        }
        const doc = await tools.read({ file_path: 'a.txt' })
        await tools.write({
          file_path: 'dir/' + doc.name,
          content: doc.body,
          meta: { author: doc.author, retries: 'invalid-num' },
        })
      `,
      bindings: SAMPLE_BINDINGS,
      toolSchemas: SAMPLE_SCHEMAS,
    })
    assert.equal(siblingBad.ok, false)
    assert.equal(siblingBad.errors.length, 2)
    assert.match(siblingBad.message, /tools\.read property "limit" expects integer, got string/)
    assert.match(siblingBad.message, /tools\.write property "meta\.retries" expects number, got string/)
    assert.doesNotMatch(siblingBad.message, /file_path/)
    assert.doesNotMatch(siblingBad.message, /content/)
    assert.doesNotMatch(siblingBad.message, /author/)
    assert.ok(siblingBad.message.endsWith('\nThe script did not run; no tool was called.'))
  })

  it('detects unbound, top-level, and unloaded-pack calls through computed dynamic control flow', async () => {
    const res = await dryRunScript({
      workerPool: pool,
      code: `
        const topName = 'ask' + '_user'
        await tools[topName]({ question: 'Proceed?' })

        const packTool = 'browser' + '_click'
        await tools[packTool]({ selector: '#go' })

        const mcpServer = 'git' + 'hub'
        await tools.mcp[mcpServer].list_issues({ repo: 'ds-bot' })

        const bogus = 'no_such_' + 'tool'
        await tools[bogus]({})
      `,
      bindings: SAMPLE_BINDINGS,
      toolSchemas: SAMPLE_SCHEMAS,
      unloadedPacks: [
        { packName: 'browser', prefix: 'browser_' },
        { packName: 'github', serverName: 'github' },
      ],
    })

    assert.equal(res.ok, false)
    assert.equal(res.errors.length, 4)
    assert.match(res.message, /tools\.ask_user is a top-level tool; call ask_user directly outside run_code/)
    assert.match(res.message, /tools\.browser_click belongs to unloaded feature pack "browser"; call use_pack\(\{ name: "browser" \}\) first/)
    assert.match(res.message, /tools\.mcp\.github\.list_issues belongs to unloaded feature pack "github"; call use_pack\(\{ name: "github" \}\) first/)
    assert.match(res.message, /Unknown tool binding tools\.no_such_tool/)
    assert.ok(res.message.endsWith('\nThe script did not run; no tool was called.'))
  })

  it('times out cleanly on infinite loop, degrades gracefully on runtime errors, respects exit(), and does not leak workers', async () => {
    // 1. Infinite loop times out within timeoutMs and degrades gracefully
    const start = Date.now()
    const loopRes = await dryRunScript({
      workerPool: pool,
      code: `
        await tools.read({ file_path: 'before.txt' })
        while (true) {}
      `,
      bindings: SAMPLE_BINDINGS,
      toolSchemas: SAMPLE_SCHEMAS,
      timeoutMs: 80,
    })
    const elapsed = Date.now() - start
    assert.equal(loopRes.ok, true)
    assert.equal(loopRes.truncated, true)
    assert.equal(loopRes.calls.length, 1)
    assert.ok(elapsed < 1000, `Expected dry-run timeout to finish quickly, took ${elapsed}ms`)

    // 2. Runtime throw in dynamic script degrades gracefully (no false positive)
    const errRes = await dryRunScript({
      workerPool: pool,
      code: `
        const x = inputs.missing_dynamic_key
        await tools.read({ file_path: x })
      `,
      inputs: {},
      bindings: SAMPLE_BINDINGS,
      toolSchemas: SAMPLE_SCHEMAS,
    })
    assert.equal(errRes.ok, true)
    assert.equal(errRes.truncated, true)

    // 3. exit() stops dry-run cleanly and ignores trailing calls
    const exitRes = await dryRunScript({
      workerPool: pool,
      code: `
        await tools.read({ file_path: 'ok.txt' })
        exit()
        await tools.read({ file_path: 999 })
      `,
      bindings: SAMPLE_BINDINGS,
      toolSchemas: SAMPLE_SCHEMAS,
    })
    assert.equal(exitRes.ok, true)
    assert.equal(exitRes.errors.length, 0)
    assert.equal(exitRes.calls.length, 1)

    // 4. Pool remains completely healthy and recycles workers cleanly after dry-run timeout
    assert.equal(pool._active.size, 0)
    const warmPidBefore = pool._idle?.worker?.child?.pid
    assert.ok(Number.isInteger(warmPidBefore), 'Expected a warm idle worker in pool')

    const dryReuse = await dryRunScript({
      workerPool: pool,
      code: `await tools.read({ file_path: 'reused.txt' })`,
      bindings: SAMPLE_BINDINGS,
      toolSchemas: SAMPLE_SCHEMAS,
    })
    assert.equal(dryReuse.ok, true)
    assert.equal(pool._idle?.worker?.child?.pid, warmPidBefore, 'Dry-run must reuse the warm pooled worker')

    const followUp = pool.run({ code: `return 'pool-healthy'` })
    const followUpRes = await followUp.result
    assert.equal(followUpRes.status, 'completed')
    assert.equal(followUpRes.returnValue, 'pool-healthy')
    assert.equal(pool._idle?.worker?.child?.pid, warmPidBefore, 'Real run reuses the same warm pooled worker')
  })

  it('preserves taint across object spread, Object.assign, and Object.entries, and accepts read({ lineNumbers: true })', async () => {
    // 1. Spread and Object.assign of tainted tool results must preserve TAINT_SENTINEL key so
    // required properties coming from the tainted object are not falsely flagged as missing.
    const spreadOk = await dryRunScript({
      workerPool: pool,
      code: `
        const prev = await tools.read({ file_path: 'spec.json' })
        const parsed = JSON.parse(prev)
        await tools.write({ ...parsed, mode: 'overwrite' })
        await tools.write(Object.assign({}, parsed, { mode: 'overwrite' }))
      `,
      bindings: SAMPLE_BINDINGS,
      toolSchemas: SAMPLE_SCHEMAS,
    })
    assert.equal(spreadOk.ok, true, spreadOk.message)

    // 2. Untainted sibling properties next to a tainted spread are still validated strictly.
    const spreadBadSibling = await dryRunScript({
      workerPool: pool,
      code: `
        const prev = await tools.read({ file_path: 'spec.json' })
        const parsed = JSON.parse(prev)
        await tools.write({ ...parsed, mode: 'append' })
      `,
      bindings: SAMPLE_BINDINGS,
      toolSchemas: SAMPLE_SCHEMAS,
    })
    assert.equal(spreadBadSibling.ok, false)
    assert.match(spreadBadSibling.message, /tools\.write property "mode" must equal "overwrite", got "append"/)

    // 3. Object.entries(tainted) yields 1 iteration so invalid calls inside the loop are caught.
    const entriesLoopBad = await dryRunScript({
      workerPool: pool,
      code: `
        const prev = await tools.read({ file_path: 'spec.json' })
        const parsed = JSON.parse(prev)
        for (const [k, v] of Object.entries(parsed)) {
          await tools.read({ file_path: 42 })
        }
      `,
      bindings: SAMPLE_BINDINGS,
      toolSchemas: SAMPLE_SCHEMAS,
    })
    assert.equal(entriesLoopBad.ok, false)
    assert.match(entriesLoopBad.message, /tools\.read property "file_path" expects string, got integer/)

    // 4. tools.read({ lineNumbers: true }) passes strict additionalProperties: false, while non-boolean fails.
    const lineNumOk = await dryRunScript({
      workerPool: pool,
      code: `await tools.read({ file_path: 'notes.md', lineNumbers: true })`,
      bindings: SAMPLE_BINDINGS,
      toolSchemas: SAMPLE_SCHEMAS,
    })
    assert.equal(lineNumOk.ok, true, lineNumOk.message)

    const lineNumBad = await dryRunScript({
      workerPool: pool,
      code: `
        const badFlag = 123
        await tools.read({ file_path: 'notes.md', lineNumbers: badFlag })
      `,
      bindings: SAMPLE_BINDINGS,
      toolSchemas: SAMPLE_SCHEMAS,
    })
    assert.equal(lineNumBad.ok, false)
    assert.match(lineNumBad.message, /tools\.read property "lineNumbers" expects boolean, got integer/)
  })
})

describe('code-mode cross-worker global memory accounting', () => {
  it('exports 512 MiB default cap, rejects oversized concurrent payloads across workers, and recovers after worker finishes', async () => {
    assert.equal(DEFAULT_GLOBAL_HELD_BYTES, 512 * 1024 * 1024)

    const cap = 64 * 1024 // 64 KiB cap for deterministic fast testing
    const pool = new ScriptWorkerPool({
      idleTtlMs: 30_000,
      graceMs: 400,
      maxGlobalHeldBytes: cap,
    })

    try {
      let releaseWorker1
      const worker1Holding = new Promise(resolve => { releaseWorker1 = resolve })
      let worker1Delivered
      const worker1HasPayload = new Promise(resolve => { worker1Delivered = resolve })

      // Worker 1 receives a 45 KiB tool_result and stays alive holding it
      const run1 = pool.run({
        code: `
          const big = await tools.load({ size: 45000 })
          await tools.wait({})
          return big.length
        `,
        bindings: [
          { path: ['load'], toolName: 'load' },
          { path: ['wait'], toolName: 'wait' },
        ],
        onToolCall: async ({ toolName, input }) => {
          if (toolName === 'load') {
            return 'A'.repeat(input.size)
          }
          worker1Delivered()
          await worker1Holding
          return { done: true }
        },
      })

      await run1.started
      await worker1HasPayload
      assert.ok(pool.totalHeldBytes >= 45_000, `Expected worker 1 to hold >= 45000 bytes, got ${pool.totalHeldBytes}`)

      // Worker 2 requests 30 KiB (45 + 30 = 75 KiB > 64 KiB cap) -> rejected cleanly with memory-budget error
      const run2 = pool.run({
        code: `
          let caught = null
          try {
            await tools.load({ size: 30000 })
          } catch (e) {
            caught = e.message
          }
          // Small 2 KiB payload still succeeds while Worker 1 holds 45 KiB
          const small = await tools.load({ size: 2000 })
          return { caught, smallLen: small.length }
        `,
        bindings: [{ path: ['load'], toolName: 'load' }],
        onToolCall: async ({ input }) => 'B'.repeat(input.size),
      })

      const res2 = await run2.result
      assert.equal(res2.status, 'completed')
      assert.match(
        res2.returnValue.caught,
        /Global script memory limit exceeded \(.*\)\. Filter or slice large outputs instead of holding them across concurrent scripts\./,
      )
      assert.equal(res2.returnValue.smallLen, 2000)

      // Oversized inputs on a new concurrent worker also get rejected cleanly before running
      const runInputsTooBig = pool.run({
        code: `return inputs.blob.length`,
        inputs: { blob: 'X'.repeat(30_000) },
      })
      const inputsTooBigRes = await runInputsTooBig.result
      assert.equal(inputsTooBigRes.status, 'failed')
      assert.equal(inputsTooBigRes.error.origin, 'memory')
      assert.match(inputsTooBigRes.error.message, /Global script memory limit exceeded/)

      // Release Worker 1 -> heldBytes resets to 0
      releaseWorker1()
      const res1 = await run1.result
      assert.equal(res1.status, 'completed')
      assert.equal(res1.returnValue, 45_000)
      assert.equal(pool.totalHeldBytes, 0)

      // Now a 45 KiB tool_result succeeds cleanly on a new worker!
      const run3 = pool.run({
        code: `
          const recovered = await tools.load({ size: 45000 })
          return recovered.length
        `,
        bindings: [{ path: ['load'], toolName: 'load' }],
        onToolCall: async ({ input }) => 'C'.repeat(input.size),
      })
      const res3 = await run3.result
      assert.equal(res3.status, 'completed')
      assert.equal(res3.returnValue, 45_000)
      assert.equal(pool.totalHeldBytes, 0)
    } finally {
      pool.dispose()
    }
  })
})
