import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { BUILTIN_CAPABILITIES, CATALOG_PACK, CATALOG_SKILLS } from '../src/host/catalog-skills.js'
import { validateCapabilityName } from '../src/host/capabilities.js'

test('built-in Catalog skills have valid names, short summaries and their own instructions', () => {
  assert.deepEqual(Object.keys(BUILTIN_CAPABILITIES).sort(), [...CATALOG_SKILLS, CATALOG_PACK].sort())
  for (const name of CATALOG_SKILLS) {
    const item = BUILTIN_CAPABILITIES[name]
    assert.equal(validateCapabilityName(name), name)
    assert.equal(item.kind, 'skill')
    assert.equal(item.builtin, true)
    assert.ok(item.description.length > 20 && item.description.length <= 2000)
    assert.match(item.content, /^# /)
    assert.doesNotMatch(item.content, /^---/)
    assert.throws(() => { item.content = '' })
  }
  assert.deepEqual([...BUILTIN_CAPABILITIES[CATALOG_PACK].items], CATALOG_SKILLS)
})

test('the bug-fix goal playbook uses only existing group tools and sharpen-ask defers group goals to goal-grill', () => {
  const tools = readFileSync(new URL('../src/host/tools.js', import.meta.url), 'utf8') + readFileSync(new URL('../src/host/goals.js', import.meta.url), 'utf8')
  const playbook = BUILTIN_CAPABILITIES['bug-fix-goal'].content
  for (const [tool] of playbook.matchAll(/\b[a-z]+_[a-z_]+\b/g)) assert.match(tools, new RegExp(`name: '${tool}'`), tool)
  assert.match(playbook, /group_goal start/)
  for (const line of BUILTIN_CAPABILITIES['bug-fix-goal'].description.split('\n').concat(playbook.split('\n')).filter(line => line.includes('post_to_group'))) assert.match(line, /from somewhere else/, line)
  assert.match(BUILTIN_CAPABILITIES['sharpen-ask'].content, /goal-grill/)
  const grill = readFileSync(new URL('../src/host/skills/goal-grill/SKILL.md', import.meta.url), 'utf8')
  for (const name of CATALOG_SKILLS) assert.doesNotMatch(grill, new RegExp(name))
})
