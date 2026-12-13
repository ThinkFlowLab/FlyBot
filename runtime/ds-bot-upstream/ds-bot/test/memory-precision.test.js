import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { agentsSystem, skillSystem } from '../src/host/learning.js'
import { memoryRules, reviewSystem, tidySystem } from '../src/host/memory-copy.js'
import { fakeContext } from './fake-ctx.js'

test('memory prompts enforce precision-first restraint and exclude task/spec/debug noise', () => {
  const review = reviewSystem()
  assert.match(review, /Most turns hold nothing worth keeping: default to \{"changes": \[\]\}/)
  assert.match(review, /Missing a borderline detail is harmless/)
  assert.doesNotMatch(review, /even in passing/)
  assert.doesNotMatch(review, /plan with a date/)
  assert.match(review, /product, UI, or feature design decisions and specs/)
  assert.match(review, /one-off work plans, sprint priorities, release schedules/)
  assert.match(review, /codebase, repo, file-path, port, config-file/)
  assert.match(review, /At most 8 changes in one answer/)

  const autoRules = memoryRules(true)
  assert.match(autoRules, /Prefer saving nothing over saving noise/)
  assert.match(autoRules, /Call bot_remember \(or bot_forget\) yourself only when the user explicitly asks/)
  assert.doesNotMatch(autoRules, /lesson from your own work/)

  const manualRules = memoryRules(false)
  assert.match(manualRules, /Prefer saving nothing over saving noise/)
  assert.match(manualRules, /feature\/UI\/PR specs/)

  const tidy = tidySystem({ who: 'one Bot', max: 12 })
  assert.doesNotMatch(tidy, /undefined/)
  assert.match(tidy, /Stale status & one-off noise/)
  assert.match(tidy, /clearly one-off past task\/release\/PR\/issue decision or debugging incident/)
  assert.match(tidy, /Never retire a lasting preference, personal\/role fact, recurring routine, or standing rule/)
})

test('learning prompts default to none, forbid duplicating AGENTS.md/memory, and guard skill updates', () => {
  const skill = skillSystem()
  assert.match(skill, /Default to "none"/)
  assert.match(skill, /AGENTS\.md/)
  assert.match(skill, /saved memory entry/)
  assert.match(skill, /High bar for updates/)
  assert.match(skill, /Never propose an update for cosmetic rewording/)

  const agents = agentsSystem()
  assert.match(agents, /Default to "none"/)
  assert.match(agents, /never rewrite lines for minor phrasing tweaks/i)
  assert.match(agents, /feature specs, plans, sprint\/release instructions, debugging incidents/)
})

test('bot_remember description and learningMemoryLines enforce precision and active-only filtering', async t => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-mem-prec-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['m1'],
    revision: 1,
    whaleStored: true,
    bots: {
      m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Lead', model: 'deepseek/v4', instructions: '', capabilities: [], createdAt: 1 },
    },
    rooms: {},
    capabilities: { items: {} },
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }))
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home, memoryReviewDelayMs: 60_000, learningTimes: { tickMs: 100_000 } })
  t.after(() => ctx.dispose())
  await rt.load()

  const rememberTool = rt.teamTools.find(tool => tool.name === 'bot_remember')
  assert.ok(rememberTool)
  assert.match(rememberTool.description, /Prefer saving nothing over saving noise/)
  assert.match(rememberTool.description, /Never save feature\/UI\/PR specs/)

  const ownDir = join(home, 'memory', 'bots', 'm1')
  const teamDir = join(home, 'memory', 'team')
  mkdirSync(ownDir, { recursive: true })
  mkdirSync(teamDir, { recursive: true })
  writeFileSync(join(ownDir, 'MEMORY.md'), [
    '- Always respond in concise Chinese. [added: 2026-01-01; source: chat]',
    '- Temporary sprint reminder. [added: 2020-01-01; source: chat; until: 2020-01-02]',
    '- Never force-push main. [added: 2026-01-02; source: chat]',
  ].join('\n') + '\n')
  writeFileSync(join(teamDir, 'MEMORY.md'), [
    '- Team release freeze is 13:00-15:00 CST. [added: 2026-01-03; source: chat]',
    '- Very long team note that should be excluded when the budget is tight. [added: 2026-01-04; source: chat]',
  ].join('\n') + '\n')

  assert.deepEqual(await rt.learningMemoryLines('missing-bot'), [])
  assert.deepEqual(await rt.learningMemoryLines('m1', 0), [])
  assert.deepEqual(await rt.learningMemoryLines('m1', -10), [])

  const all = await rt.learningMemoryLines('m1', 3_000)
  assert.deepEqual(all, [
    'Always respond in concise Chinese.',
    'Never force-push main.',
    'Team release freeze is 13:00-15:00 CST.',
    'Very long team note that should be excluded when the budget is tight.',
  ])

  // Tight budget still reserves space for team memory when both own and team memory exist,
  // and formatted output (`- <entry>\n...`) stays strictly within budget.
  const tightBudget = 120
  const tight = await rt.learningMemoryLines('m1', tightBudget)
  assert.ok(tight.includes('Always respond in concise Chinese.'), 'keeps top own memory entry')
  assert.ok(tight.includes('Team release freeze is 13:00-15:00 CST.'), 'reserves quota so own memory cannot starve team rules')
  const formatted = tight.map(entry => `- ${entry}`).join('\n')
  assert.ok(formatted.length <= tightBudget, `formatted length ${formatted.length} must fit within budget ${tightBudget}`)
})
