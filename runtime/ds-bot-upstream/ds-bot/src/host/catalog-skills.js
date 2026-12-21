// Built-in Catalog skills: original DS Bot practices that a Bot loads with use_pack only after a Bot is given them in catalog mode.
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), 'skills', 'catalog')
export const CATALOG_SKILLS = ['prove-it-works', 'verification-skill', 'bug-fix-goal', 'test-first', 'blast-radius', 'sharpen-ask']
export const CATALOG_PACK = 'verified-work'

const parse = (name) => {
  const text = readFileSync(join(ROOT, name, 'SKILL.md'), 'utf8')
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text)
  if (!match) throw new Error(`Catalog skill ${name} has no frontmatter.`)
  const fields = Object.fromEntries(match[1].split(/\r?\n/).map(line => /^([a-z]+):\s*(.*)$/.exec(line)).filter(Boolean).map(([, key, value]) => [key, value.trim()]))
  if (fields.name !== name || !fields.description) throw new Error(`Catalog skill ${name} needs a matching name and a description.`)
  return { name, kind: 'skill', description: fields.description, content: match[2].trim() }
}

const fixed = item => Object.freeze({ ...item, builtin: true, createdBy: null, createdAt: 0, updatedAt: 0 })

export const BUILTIN_CAPABILITIES = Object.freeze(Object.fromEntries([
  ...CATALOG_SKILLS.map(name => fixed(parse(name))),
  fixed({ name: CATALOG_PACK, kind: 'pack', description: 'DS Bot verification practices: prove it works, test first, blast radius, sharpen the request, write a verification skill, run a bug fix as a group goal.', items: Object.freeze([...CATALOG_SKILLS]) }),
].map(item => [item.name, item])))

// Saved items shadow a built-in of the same name, so an older saved capability keeps working;
// a built-in pack then leaves that name out instead of loading the saved item in its place.
export function mergeCapabilityLibrary(savedItems) {
  const saved = savedItems ?? {}
  const merged = { ...BUILTIN_CAPABILITIES, ...saved }
  for (const item of Object.values(BUILTIN_CAPABILITIES)) {
    if (item.kind !== 'pack' || Object.hasOwn(saved, item.name) || !item.items.some(child => Object.hasOwn(saved, child))) continue
    merged[item.name] = { ...item, items: item.items.filter(child => !Object.hasOwn(saved, child)) }
  }
  return merged
}
