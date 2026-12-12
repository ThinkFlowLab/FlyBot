// Regression tests for approval-review standalone fence parsing and in-cwd
// absolute path normalization with pre-normalization traversal guards.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import { parseInspection, parseReview, reviewApproval } from '../src/host/approval-review.js'

test('approval-review parses standalone fenced JSON while still rejecting prefix prose, and normalizes in-cwd absolute inspect_target paths', async (t) => {
  const validJson = '{"risk_level":"low","user_authorization":{"level":"unknown","evidence":[]},"outcome":"allow","rationale":"Safe."}'
  assert.equal(parseReview(`\`\`\`json\n${validJson}\n\`\`\``).outcome, 'allow')
  assert.throws(() => parseReview(`\`\`\`json${validJson}\`\`\``), err => err.code === 'invalid-response')
  assert.throws(() => parseReview(`Sure!\n\`\`\`json\n${validJson}\n\`\`\``), err => err.code === 'invalid-response')
  assert.equal(parseInspection('```json\n{"inspect":{"kind":"inspect_target","target":"a.js","reason":"check"}}\n```')?.target, 'a.js')

  const root = mkdtempSync(join(tmpdir(), 'dsb-hc-ap-unit-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const project = join(root, 'proj')
  mkdirSync(join(project, 'scripts'), { recursive: true })
  writeFileSync(join(project, 'scripts', 'ok.js'), 'console.log("ok")\n')
  const outside = join(root, 'secret.txt')
  writeFileSync(outside, 'outside-secret\n')

  const cordis = new Context()
  const realfs = new LocalFileSystem(cordis, { cwd: project, diffBasisMaxBytes: 1024 * 1024 })
  t.after(() => cordis.dispose?.().catch(() => {}))

  const seenEvidence = []
  const script = [
    JSON.stringify({ inspect: { kind: 'inspect_target', target: join(project, 'scripts', 'ok.js'), reason: 'in-cwd abs path' } }),
    JSON.stringify({ inspect: { kind: 'inspect_target', target: outside, reason: 'outside-cwd abs path' } }),
    JSON.stringify({ inspect: { kind: 'inspect_target', target: `${project}/scripts/../scripts/ok.js`, reason: 'abs path with ..' } }),
    validJson,
  ]
  let idx = 0
  const rt = {
    state: { prefs: {} },
    botOf: () => ({ id: 'b', permission: 'review' }),
    roomOf: () => undefined,
    resolveAgent: async id => ({ id, session: { id, header: {} } }),
    defaultBotModel: async () => 'mock/v4',
    async *eventsBackwards() {},
    ctx: {
      get: name => (name === 'fs' ? realfs : undefined),
      llm: {
        resolveModelInfo: async () => ({ defaultMaxTokens: 4096 }),
        listConfigurableProviders: () => [{ provider: 'mock', defaultBaseURL: 'http://127.0.0.1/v1' }],
        async *stream(opts) {
          const last = opts.messages?.at(-1)?.content?.[0]?.text ?? ''
          if (last.includes('"evidence"')) seenEvidence.push(JSON.parse(last).evidence[0])
          yield { type: 'text-delta', index: 0, text: script[idx++] }
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
      },
    },
  }
  const verdict = await reviewApproval(rt, {
    request: { toolName: 'bash', callId: 'c1' },
    owner: { ownerSessionId: 'b', sessionId: 'b', botId: 'b' },
    evidence: { kind: 'tool', tool: 'bash', cwd: project, arguments: { command: 'node scripts/ok.js' } },
    validateEvidence: async () => {},
    signal: AbortSignal.timeout(10_000),
    onModel: () => {},
  })
  assert.equal(verdict.decision, 'allow')
  assert.equal(seenEvidence[0]?.result?.exists, true, 'in-cwd absolute path should normalize and read cleanly')
  assert.equal(seenEvidence[1]?.result?.error, 'target outside the action scope', 'outside-cwd absolute path must still be refused')
  assert.equal(seenEvidence[2]?.result?.error, 'target outside the action scope', 'absolute path with .. must be refused before relative()')
})
