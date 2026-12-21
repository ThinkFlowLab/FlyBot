import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import {
  MAX_SCRIPT_TEXT_BYTES,
  ScriptCallError,
  parseScriptCall,
} from '../src/host/code-mode/parser.js'
import {
  ADAPTED_RETURN_TYPES,
  DEFAULT_PROGRAM_TOOLS,
  TOP_LEVEL_ONLY_TOOLS,
  buildBindings,
  isDirectTool,
  isProgramTool,
  renderDeltaBindings,
  renderScriptSdk,
  schemaToTs,
  toolFingerprint,
} from '../src/host/code-mode/sdk-gen.js'
import { preflightScript } from '../src/host/code-mode/preflight.js'

const SAMPLE_TOOLS = [
  {
    name: 'read',
    description: 'Read UTF-8 text from a file. Supports optional line offset and limit.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Workspace-relative file path' },
        offset: { anyOf: [{ type: 'integer' }, { type: 'null' }], description: '1-based start line' },
        limit: { type: ['integer', 'null'], description: 'Maximum lines to read' },
      },
      required: ['path'],
      additionalProperties: false,
    },
  },
  {
    name: 'write',
    description: 'Write full content to a file.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Destination path' },
        content: { type: 'string', description: 'UTF-8 content' },
        overwrite: { type: 'boolean', description: 'Allow replacing an existing file' },
      },
      required: ['path', 'content'],
      additionalProperties: false,
    },
  },
  {
    name: 'apply_patch',
    description: 'Apply a unified patch to workspace files.',
    parameters: {
      type: 'object',
      properties: {
        input: { type: 'string', description: 'Patch text' },
      },
      required: ['input'],
      additionalProperties: false,
    },
  },
  {
    name: 'bash',
    description: 'Execute a shell command.',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Command string' },
      },
      required: ['command'],
    },
  },
  {
    name: 'ask_user',
    description: 'Ask the user a question card.',
    parameters: {
      type: 'object',
      properties: {
        question: { type: 'string' },
      },
      required: ['question'],
    },
  },
  {
    name: 'message_bot',
    description: 'Send a message to another Bot.',
    parameters: {
      type: 'object',
      properties: {
        to: { type: 'string' },
        text: { type: 'string' },
      },
      required: ['to', 'text'],
    },
  },
  {
    name: 'browser_snapshot',
    description: 'Take a browser accessibility snapshot.',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'browser_handoff',
    description: 'Hand the browser back to the user.',
    parameters: { type: 'object', properties: { reason: { type: 'string' } }, required: ['reason'] },
  },
  {
    name: 'office_render',
    description: 'Render office document pages to images.',
    parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
  },
  {
    name: 'mail_read',
    description: 'Read a mail message by id.',
    parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
  },
  {
    name: 'mail_send',
    description: 'Send an email after user confirmation.',
    parameters: { type: 'object', properties: { to: { type: 'string' } }, required: ['to'] },
  },
  {
    name: 'mcp__github__list_issues',
    description: 'List GitHub issues for a repository.',
    parameters: {
      type: 'object',
      properties: {
        repo: { type: 'string', description: 'Owner/repo slug' },
        state: { enum: ['open', 'closed', null], description: 'Issue state filter' },
      },
      required: ['repo'],
      additionalProperties: false,
    },
  },
  {
    name: 'run_code',
    description: 'Run a JavaScript script.',
    parameters: { type: 'object', properties: { code: { type: 'string' } }, required: ['code'] },
  },
  {
    name: 'wait_for_script',
    description: 'Wait for a background script.',
    parameters: { type: 'object', properties: { scriptId: { type: 'string' } }, required: ['scriptId'] },
  },
]

describe('code-mode parser.js', () => {
  test('parses leading @script and @input directives with accurate lineOffset and statementAt', () => {
    const raw = [
      '',
      '// @script: {"startInBackground": true}',
      '',
      "// @input: patch <<'END_PATCH'",
      '*** Begin Patch',
      '*** End Patch',
      'END_PATCH',
      '',
      'const res = await tools.apply_patch(inputs.patch)',
      'return res',
    ].join('\n')

    const parsed = parseScriptCall(raw)
    assert.deepEqual(parsed.control, { startInBackground: true })
    assert.deepEqual(parsed.inputs, { patch: '*** Begin Patch\n*** End Patch' })
    assert.equal(parsed.lineOffset, 8)
    assert.deepEqual(parsed.interleavedInputs, [])
    assert.equal(parsed.code, 'const res = await tools.apply_patch(inputs.patch)\nreturn res')
    assert.equal(parsed.statementAt(1), 'const res = await tools.apply_patch(inputs.patch)')
    assert.equal(parsed.statementAt(2), 'return res')
    assert.equal(parsed.statementAt(0), undefined)
    assert.equal(parsed.statementAt(99), undefined)
  })

  test('extracts interleaved @input blocks while preserving exact JS line numbers', () => {
    const raw = [
      'const a = 1',
      "  // @input: body <<'EOF_BODY'",
      'line one',
      'line two',
      'EOF_BODY',
      'const b = inputs.body',
      'return { a, b }',
    ].join('\n')

    const parsed = parseScriptCall(raw)
    assert.equal(parsed.lineOffset, 0)
    assert.deepEqual(parsed.interleavedInputs, ['body'])
    assert.deepEqual(parsed.inputs, { body: 'line one\nline two' })

    const codeLines = parsed.code.split('\n')
    assert.equal(codeLines.length, 7)
    assert.equal(codeLines[0], 'const a = 1')
    assert.equal(codeLines[1], '')
    assert.equal(codeLines[2], '')
    assert.equal(codeLines[3], '')
    assert.equal(codeLines[4], '')
    assert.equal(codeLines[5], 'const b = inputs.body')
    assert.equal(codeLines[6], 'return { a, b }')
    assert.equal(parsed.statementAt(6), 'const b = inputs.body')
    assert.equal(parsed.statementAt(7), 'return { a, b }')
  })

  test('does not treat @input inside a string expression as an interleaved directive', () => {
    const raw = [
      'const hint = "// @input: fake <<\'EOF\'"',
      'return hint',
    ].join('\n')

    const parsed = parseScriptCall(raw)
    assert.deepEqual(parsed.inputs, {})
    assert.deepEqual(parsed.interleavedInputs, [])
    assert.equal(parsed.code, raw)
  })

  test('handles empty heredoc block and preserves trailing newline via blank line before closing tag', () => {
    const raw = [
      "// @input: empty <<'END_EMPTY'",
      'END_EMPTY',
      "// @input: trailing <<'END_TRAIL'",
      'hello world',
      '',
      'END_TRAIL',
      'return [inputs.empty, inputs.trailing]',
    ].join('\n')

    const parsed = parseScriptCall(raw)
    assert.equal(parsed.inputs.empty, '')
    assert.equal(parsed.inputs.trailing, 'hello world\n')
  })

  test('rejects tag collision when extracted JS body contains a line equal to any input closing tag', () => {
    const raw = [
      "// @input: data <<'MARKER'",
      'payload',
      'MARKER',
      'const x = `',
      'MARKER',
      '`',
    ].join('\n')

    assert.throws(
      () => parseScriptCall(raw),
      err => err instanceof ScriptCallError && err.line === 5 && /MARKER/.test(err.message),
    )
  })

  test('rejects duplicate input names across leading and interleaved blocks', () => {
    const rawLeadingDup = [
      "// @input: x <<'A'",
      '1',
      'A',
      "// @input: x <<'B'",
      '2',
      'B',
      'return inputs.x',
    ].join('\n')
    assert.throws(
      () => parseScriptCall(rawLeadingDup),
      err => err instanceof ScriptCallError && err.line === 4 && /Duplicate/.test(err.message),
    )

    const rawMixedDup = [
      "// @input: x <<'A'",
      '1',
      'A',
      'const v = inputs.x',
      "// @input: x <<'B'",
      '2',
      'B',
      'return v',
    ].join('\n')
    assert.throws(
      () => parseScriptCall(rawMixedDup),
      err => err instanceof ScriptCallError && err.line === 5 && /Duplicate/.test(err.message),
    )
  })

  test('rejects nested @input opener inside an interleaved @input block', () => {
    const raw = [
      'const start = 1',
      "// @input: first <<'END'",
      'abc',
      "// @input: second <<'END'",
      'def',
      'END',
      'return start',
    ].join('\n')

    assert.throws(
      () => parseScriptCall(raw),
      err => err instanceof ScriptCallError && err.line === 4 && /Nested/.test(err.message),
    )
  })

  test('merges explicitInputs and rejects collisions or non-string values', () => {
    const parsed = parseScriptCall(
      "// @input: a <<'EOF'\nalpha\nEOF\nreturn [inputs.a, inputs.b]",
      { b: 'beta' },
    )
    assert.deepEqual(parsed.inputs, { a: 'alpha', b: 'beta' })

    assert.throws(
      () => parseScriptCall("// @input: a <<'EOF'\nalpha\nEOF\nreturn inputs.a", { a: 'dup' }),
      err => err instanceof ScriptCallError && /Duplicate/.test(err.message),
    )

    assert.throws(
      () => parseScriptCall('return 1', { count: 42 }),
      err => err instanceof ScriptCallError && /must be a string/.test(err.message),
    )

    assert.throws(
      () => parseScriptCall('return 1', ['not-an-object']),
      err => err instanceof ScriptCallError && /plain object/.test(err.message),
    )
  })

  test('rejects scripts exceeding MAX_SCRIPT_TEXT_BYTES (UTF-8 byte length)', () => {
    assert.equal(MAX_SCRIPT_TEXT_BYTES, 1024 * 1024)
    // 4-byte UTF-8 character repeated so char length < 1 MiB but byte length > 1 MiB.
    const overLimit = `// ${'😀'.repeat(262_200)}\nreturn 1`
    assert.ok(overLimit.length < MAX_SCRIPT_TEXT_BYTES)
    assert.ok(Buffer.byteLength(overLimit, 'utf8') > MAX_SCRIPT_TEXT_BYTES)
    assert.throws(
      () => parseScriptCall(overLimit),
      err => err instanceof ScriptCallError && /maximum size/.test(err.message),
    )
  })

  test('validates @script control directive strictly', () => {
    assert.throws(
      () => parseScriptCall('// @script: {"timeout": 10}\nreturn 1'),
      err => err instanceof ScriptCallError && err.line === 1 && /Unknown @script option/.test(err.message),
    )
    assert.throws(
      () => parseScriptCall('// @script: {"startInBackground": false}\nreturn 1'),
      err => err instanceof ScriptCallError && err.line === 1 && /must be true/.test(err.message),
    )
    assert.throws(
      () => parseScriptCall('// @script: {}\n// @script: {}\nreturn 1'),
      err => err instanceof ScriptCallError && err.line === 2 && /Duplicate @script/.test(err.message),
    )
    assert.throws(
      () => parseScriptCall('const x = 1\n// @script: {"startInBackground": true}\nreturn x'),
      err => err instanceof ScriptCallError && err.line === 2 && /before program code/.test(err.message),
    )
  })

  test('rejects invalid input identifiers and empty script bodies', () => {
    assert.throws(
      () => parseScriptCall("// @input: bad-name <<'EOF'\nhi\nEOF\nreturn 1"),
      err => err instanceof ScriptCallError && err.line === 1 && /Invalid @input identifier/.test(err.message),
    )
    assert.throws(
      () => parseScriptCall("// @input: onlyInput <<'EOF'\nhi\nEOF\n   \n"),
      err => err instanceof ScriptCallError && /empty/.test(err.message),
    )
  })
})

describe('code-mode sdk-gen.js', () => {
  test('classifies program tools and direct tools accurately across all modes', () => {
    assert.ok(TOP_LEVEL_ONLY_TOOLS.has('ask_user'))
    assert.ok(TOP_LEVEL_ONLY_TOOLS.has('message_bot'))
    assert.ok(TOP_LEVEL_ONLY_TOOLS.has('browser_handoff'))
    assert.ok(TOP_LEVEL_ONLY_TOOLS.has('mail_send'))
    assert.ok(TOP_LEVEL_ONLY_TOOLS.has('run_code'))
    assert.ok(TOP_LEVEL_ONLY_TOOLS.has('wait_for_script'))
    assert.ok(TOP_LEVEL_ONLY_TOOLS.has('delete_section'))
    assert.ok(DEFAULT_PROGRAM_TOOLS.has('read'))
    assert.ok(DEFAULT_PROGRAM_TOOLS.has('apply_patch'))
    assert.ok(DEFAULT_PROGRAM_TOOLS.has('office_render'))

    // off mode
    assert.equal(isProgramTool('read', 'off'), false)
    assert.equal(isDirectTool('read', 'off'), true)
    assert.equal(isDirectTool('mcp__github__list_issues', 'off'), true)

    // hybrid mode: MCP folds into run_code by default, native tools remain direct
    assert.equal(isProgramTool('read', 'hybrid'), true)
    assert.equal(isProgramTool('mcp__github__list_issues', 'hybrid'), true)
    assert.equal(isProgramTool('browser_snapshot', 'hybrid'), true)
    assert.equal(isProgramTool('browser_handoff', 'hybrid'), false)
    assert.equal(isProgramTool('mail_read', 'hybrid'), true)
    assert.equal(isProgramTool('mail_send', 'hybrid'), false)
    assert.equal(isProgramTool('ask_user', 'hybrid'), false)
    assert.equal(isProgramTool('run_code', 'hybrid'), false)
    assert.equal(isProgramTool('wait_for_script', 'hybrid'), false)

    assert.equal(isDirectTool('read', 'hybrid'), true)
    assert.equal(isDirectTool('ask_user', 'hybrid'), true)
    assert.equal(isDirectTool('run_code', 'hybrid'), true)
    assert.equal(isDirectTool('wait_for_script', 'hybrid'), true)
    assert.equal(isDirectTool('mcp__github__list_issues', 'hybrid'), false)
    assert.equal(isDirectTool('mcp__github__list_issues', 'hybrid', { foldMcpInHybrid: false }), true)

    // script mode: only TOP_LEVEL_ONLY_TOOLS + run_code/wait_for_script are direct
    assert.equal(isDirectTool('ask_user', 'script'), true)
    assert.equal(isDirectTool('message_bot', 'script'), true)
    assert.equal(isDirectTool('run_code', 'script'), true)
    assert.equal(isDirectTool('wait_for_script', 'script'), true)
    assert.equal(isDirectTool('read', 'script'), false)
    assert.equal(isDirectTool('bash', 'script'), false)
    assert.equal(isDirectTool('mcp__github__list_issues', 'script'), false)

    // code-only mode: everything except run_code/wait_for_script is programmatic
    assert.equal(isProgramTool('ask_user', 'code-only'), true)
    assert.equal(isProgramTool('run_code', 'code-only'), false)
    assert.equal(isProgramTool('wait_for_script', 'code-only'), false)
    assert.equal(isDirectTool('ask_user', 'code-only'), false)
    assert.equal(isDirectTool('run_code', 'code-only'), true)
    assert.equal(isDirectTool('wait_for_script', 'code-only'), true)
  })

  test('buildBindings creates deterministic sorted paths and resolves MCP collisions', () => {
    const tools = [
      { name: 'mcp__my-srv__get-item' },
      { name: 'mcp__my_srv__get_item' },
      { name: 'read' },
      { name: 'ask_user' },
      { name: 'bash' },
    ]
    const forward = buildBindings(tools, 'script')
    const reversed = buildBindings([...tools].reverse(), 'script')

    assert.deepEqual(forward, reversed)
    assert.deepEqual(
      forward.map(b => b.dotPath),
      ['bash', 'mcp.my_srv.get_item', 'mcp.my_srv.get_item_2', 'read'],
    )
    assert.deepEqual(forward[1].path, ['mcp', 'my_srv', 'get_item'])
    assert.equal(forward[1].toolName, 'mcp__my-srv__get-item')
    assert.equal(forward[2].toolName, 'mcp__my_srv__get_item')
  })

  test('schemaToTs produces compact TS without open-object noise, strips optional null in input mode, and handles $ref cycles', () => {
    const schema = {
      type: 'object',
      $defs: {
        Tag: { type: 'string' },
        Node: {
          type: 'object',
          properties: {
            id: { type: 'integer' },
            next: { $ref: '#/$defs/Node' },
          },
          required: ['id'],
        },
      },
      properties: {
        name: { type: 'string' },
        optUnion: { anyOf: [{ type: 'string' }, { type: 'null' }] },
        optTypeArray: { type: ['number', 'null'] },
        optEnum: { enum: ['a', 'b', null] },
        reqNullable: { anyOf: [{ type: 'string' }, { type: 'null' }] },
        tagA: { $ref: '#/$defs/Tag' },
        tagB: { $ref: '#/$defs/Tag' },
        node: { $ref: '#/$defs/Node' },
        kind: { const: 'v1' },
      },
      required: ['name', 'reqNullable'],
      additionalProperties: true,
    }

    const inputTs = schemaToTs(schema, { mode: 'input' })
    assert.ok(!inputTs.includes('Record<string, JsonValue>'))
    assert.ok(inputTs.includes('optUnion?: string;'))
    assert.ok(inputTs.includes('optTypeArray?: number;'))
    assert.ok(inputTs.includes('optEnum?: "a" | "b";'))
    assert.ok(inputTs.includes('reqNullable: string | null;'))
    // Sibling $refs to Tag both resolve cleanly without false cycle detection.
    assert.ok(inputTs.includes('tagA?: string;'))
    assert.ok(inputTs.includes('tagB?: string }'))
    // Recursive Node stops cleanly with unknown.
    assert.ok(inputTs.includes('node?: { id: number; next?: unknown }'))
    assert.ok(inputTs.includes('kind?: "v1"'))

    const outputTs = schemaToTs(schema, { mode: 'output' })
    assert.ok(outputTs.includes('optUnion?: string | null;'))
    assert.ok(outputTs.includes('optTypeArray?: number | null;'))
  })

  test('renderScriptSdk emits accurate adapted return types, apply_patch string overload, sentence-truncated descriptions, and hybrid param-doc omission', () => {
    const longDesc = 'First sentence explains the core operation clearly and thoroughly for developers. ' +
      'Second sentence adds helpful detail about behavior under edge cases. ' +
      'Third sentence pushes the overall description well beyond the two hundred twenty character budget so truncation triggers cleanly.'

    const tools = [
      ...SAMPLE_TOOLS,
      {
        name: 'glob',
        description: longDesc,
        parameters: { type: 'object', properties: { pattern: { type: 'string', description: 'Glob pattern' } }, required: ['pattern'] },
      },
    ]

    const scriptSdk = renderScriptSdk(tools, { mode: 'script' })
    assert.ok(scriptSdk.includes('Promise.all'))
    assert.ok(scriptSdk.includes('// @input:'))
    assert.ok(scriptSdk.includes('startInBackground'))
    assert.ok(scriptSdk.includes('wait_for_script'))
    assert.ok(scriptSdk.includes('64 KiB'))
    assert.ok(scriptSdk.includes(`read(input: { path: string; limit?: number; lineNumbers?: boolean; offset?: number }): Promise<${ADAPTED_RETURN_TYPES.read}>;`))
    assert.ok(scriptSdk.includes(`apply_patch(input: string | { input: string }): Promise<${ADAPTED_RETURN_TYPES.apply_patch}>;`))
    assert.ok(scriptSdk.includes(`glob(input: { pattern: string }): Promise<${ADAPTED_RETURN_TYPES.glob}>;`))
    assert.ok(scriptSdk.includes('list_issues(input: { repo: string; state?: "open" | "closed" }): Promise<unknown>;'))
    // Parameter docs included in script mode
    assert.ok(scriptSdk.includes('// - path: Workspace-relative file path'))
    assert.ok(scriptSdk.includes('// - repo: Owner/repo slug'))
    // Top-level-only tools excluded
    assert.ok(!scriptSdk.includes('ask_user('))
    assert.ok(!scriptSdk.includes('browser_handoff('))
    assert.ok(!scriptSdk.includes('mail_send('))

    // Truncated glob description must be single-line, <= 220 chars, cut at sentence boundary
    const globDescLine = scriptSdk.split('\n').find(line => line.includes('First sentence explains'))
    assert.ok(globDescLine)
    const commentText = globDescLine.trim().replace(/^\/\/\s*/, '')
    assert.ok(commentText.length <= 220)
    assert.ok(commentText.endsWith('.'))

    // Hybrid mode omits redundant param docs for native direct tools, keeps them for folded MCP tools
    const hybridSdk = renderScriptSdk(tools, { mode: 'hybrid' })
    assert.ok(!hybridSdk.includes('// - path: Workspace-relative file path'))
    assert.ok(hybridSdk.includes('// - repo: Owner/repo slug'))
  })

  test('renderDeltaBindings produces deterministic 16-hex SHA-256 fingerprints independent of schema key order', () => {
    const toolA = {
      name: 'mcp__linear__list_issues',
      description: 'List Linear issues.',
      parameters: {
        type: 'object',
        required: ['team'],
        properties: { team: { type: 'string', description: 'Team key' }, limit: { type: 'integer' } },
      },
    }
    const toolASame = {
      name: 'mcp__linear__list_issues',
      description: 'List Linear issues.',
      parameters: {
        properties: { limit: { type: 'integer' }, team: { description: 'Team key', type: 'string' } },
        required: ['team'],
        type: 'object',
      },
    }
    const toolChanged = {
      ...toolA,
      description: 'List Linear issues with filters.',
    }

    const fp1 = toolFingerprint(toolA)
    const fp2 = toolFingerprint(toolASame)
    const fp3 = toolFingerprint(toolChanged)

    assert.match(fp1, /^[0-9a-f]{16}$/)
    assert.equal(fp1, fp2)
    assert.notEqual(fp1, fp3)

    const delta1 = renderDeltaBindings([toolA], 'script')
    const delta2 = renderDeltaBindings([toolASame], 'script')
    assert.equal(delta1, delta2)
    assert.ok(delta1.startsWith('Script tools loaded:\n```ts\n'))
    assert.ok(delta1.includes(fp1))
    assert.ok(delta1.includes('linear: {'))
    assert.ok(delta1.includes('list_issues('))
  })
})

describe('code-mode preflight.js', () => {
  const bindings = buildBindings(SAMPLE_TOOLS, 'script')

  test('passes valid scripts and returns discovered calls', () => {
    const code = [
      'const content = await tools.read({ path: "README.md", offset: 1 })',
      'const issues = await tools.mcp.github.list_issues({ repo: "Fei/DS-Bot" })',
      'return { len: content.length, count: issues.length }',
    ].join('\n')

    const res = preflightScript({ code, bindings, toolSchemas: SAMPLE_TOOLS })
    assert.equal(res.ok, true)
    assert.equal(res.calls.length, 2)
    assert.equal(res.calls[0].toolName, 'read')
    assert.equal(res.calls[1].toolName, 'mcp__github__list_issues')
  })

  test('reports syntax errors with exact line:column, quoted source line, and closing sentence', () => {
    const code = 'const a = 1\nconst b = (\nreturn a'
    const res = preflightScript({ code, bindings, toolSchemas: SAMPLE_TOOLS })
    assert.equal(res.ok, false)
    assert.equal(res.diagnostics.length, 1)
    assert.equal(res.diagnostics[0].line, 3)
    assert.equal(res.diagnostics[0].column, 1)
    assert.equal(res.diagnostics[0].lineText, 'return a')
    assert.ok(res.message.includes('Line 3:1:'))
    assert.ok(res.message.includes('> return a'))
    assert.ok(res.message.endsWith('The script did not run; no tool was called.'))
  })

  test('refuses static import/export syntax and dynamic import() cleanly', () => {
    const resImport = preflightScript({
      code: 'import fs from "node:fs"\nreturn fs',
      bindings,
      toolSchemas: SAMPLE_TOOLS,
    })
    assert.equal(resImport.ok, false)
    assert.ok(/import\/export/i.test(resImport.diagnostics[0].message))
    assert.ok(/tools\.\*/.test(resImport.diagnostics[0].message))

    const resDynamic = preflightScript({
      code: 'const fs = await import("node:fs")\nreturn fs',
      bindings,
      toolSchemas: SAMPLE_TOOLS,
    })
    assert.equal(resDynamic.ok, false)
    assert.ok(/import\(\)/i.test(resDynamic.diagnostics[0].message))
  })

  test('flags unknown bindings, top-level-only tools, and unloaded feature packs', () => {
    const code = [
      'await tools.ask_user({ question: "Proceed?" })',
      'await tools.message_bot({ to: "helper", text: "hi" })',
      'await tools.mcp.slack.post_message({ channel: "#dev" })',
      'await tools.office_export({ path: "a.docx" })',
      'await tools.nonexistent({ x: 1 })',
    ].join('\n')

    const res = preflightScript({
      code,
      bindings,
      toolSchemas: SAMPLE_TOOLS,
      unloadedPacks: [
        { packName: 'slack', serverName: 'slack' },
        { packName: 'office-pro', prefix: 'office_' },
      ],
    })
    assert.equal(res.ok, false)
    assert.equal(res.diagnostics.length, 5)
    assert.match(res.diagnostics[0].message, /tools\.ask_user is a top-level tool; call ask_user directly outside run_code\./)
    assert.match(res.diagnostics[1].message, /tools\.message_bot is a top-level tool; call message_bot directly outside run_code\./)
    assert.match(res.diagnostics[2].message, /unloaded feature pack "slack"; call use_pack\(\{ name: "slack" \}\) first\./)
    assert.match(res.diagnostics[3].message, /unloaded feature pack "office-pro"; call use_pack\(\{ name: "office-pro" \}\) first\./)
    assert.match(res.diagnostics[4].message, /Unknown tool binding tools\.nonexistent\./)
  })

  test('detects missing required properties, unknown properties, and scalar literal type mismatches', () => {
    const code = [
      'await tools.read({})',
      'await tools.read({ path: 123, bogus: true })',
      'await tools.write({ path: "a.txt", content: "hi", overwrite: "yes" })',
      'await tools.read({ path: "a.txt", offset: 2.5 })',
    ].join('\n')

    const res = preflightScript({ code, bindings, toolSchemas: SAMPLE_TOOLS })
    assert.equal(res.ok, false)
    const msgs = res.diagnostics.map(d => d.message)
    assert.ok(msgs.some(m => m.includes('missing required property "path"')))
    assert.ok(msgs.some(m => m.includes('unknown property "bogus"')))
    assert.ok(msgs.some(m => m.includes('property "path" expects string, got integer')))
    assert.ok(msgs.some(m => m.includes('property "overwrite" expects boolean, got string')))
    assert.ok(msgs.some(m => m.includes('property "offset" expects integer | null, got number')))
  })

  test('passes through dynamic variables, spreads, computed keys, and shadowed tools variables', () => {
    const code = [
      'const args = { path: "a.txt" }',
      'await tools.read(args)',
      'await tools.read({ ...args })',
      'const k = "path"',
      'await tools.read({ [k]: "a.txt" })',
      'await tools.read({ path: getPath(), offset: computeOffset() })',
      'function localHelper(tools) { return tools.anythingCustom({ whatever: 1 }) }',
      '{ const tools = { fake() {} }; tools.fake() }',
      'try { throw new Error() } catch (tools) { tools.customErr() }',
      'return localHelper',
    ].join('\n')

    const res = preflightScript({ code, bindings, toolSchemas: SAMPLE_TOOLS })
    assert.equal(res.ok, true, res.message)
    assert.equal(res.calls.length, 4)
  })

  test('allows bare string and inputs.* calls to apply_patch while rejecting invalid literals', () => {
    const okRes = preflightScript({
      code: [
        'await tools.apply_patch(inputs.patch)',
        'await tools.apply_patch("*** Begin Patch\\n*** End Patch")',
        'await tools.apply_patch({ input: inputs.patch })',
      ].join('\n'),
      bindings,
      toolSchemas: SAMPLE_TOOLS,
    })
    assert.equal(okRes.ok, true, okRes.message)
    assert.equal(okRes.calls.length, 3)

    const badRes = preflightScript({
      code: [
        'await tools.apply_patch(42)',
        'await tools.apply_patch({})',
      ].join('\n'),
      bindings,
      toolSchemas: SAMPLE_TOOLS,
    })
    assert.equal(badRes.ok, false)
    assert.equal(badRes.diagnostics.length, 2)
    assert.match(badRes.diagnostics[0].message, /expects string or object/)
    assert.match(badRes.diagnostics[1].message, /missing required property "input"/)
  })

  test('supports bracket access, caps diagnostics at 8, and aligns line numbers with parser interleaved @input', () => {
    const manyBadCalls = Array.from({ length: 12 }, (_, i) => `await tools.unknown_${i}()`).join('\n')
    const capped = preflightScript({ code: manyBadCalls, bindings, toolSchemas: SAMPLE_TOOLS })
    assert.equal(capped.ok, false)
    assert.equal(capped.diagnostics.length, 8)
    assert.equal(capped.diagnostics[0].line, 1)
    assert.equal(capped.diagnostics[7].line, 8)

    // Integration: parser interleaved @input keeps exact line numbers for preflight diagnostics
    const raw = [
      'const p = "a.txt"',
      "// @input: patch <<'END_P'",
      'line 1',
      'line 2',
      'END_P',
      'await tools["read"]({ path: 999 })',
    ].join('\n')
    const parsed = parseScriptCall(raw)
    const pre = preflightScript({ code: parsed.code, bindings, toolSchemas: SAMPLE_TOOLS })
    assert.equal(pre.ok, false)
    assert.equal(pre.diagnostics[0].line, 6)
    assert.equal(parsed.statementAt(pre.diagnostics[0].line), 'await tools["read"]({ path: 999 })')
  })

  test('exempts read lineNumbers?: boolean even under additionalProperties: false while validating its type', () => {
    const okRes = preflightScript({
      code: 'await tools.read({ path: "README.md", lineNumbers: true })',
      bindings,
      toolSchemas: SAMPLE_TOOLS,
    })
    assert.equal(okRes.ok, true, okRes.message)
    assert.equal(okRes.calls.length, 1)

    const badRes = preflightScript({
      code: 'await tools.read({ path: "README.md", lineNumbers: "yes" })',
      bindings,
      toolSchemas: SAMPLE_TOOLS,
    })
    assert.equal(badRes.ok, false)
    assert.match(badRes.diagnostics[0].message, /property "lineNumbers" expects boolean, got string/)
  })
})
