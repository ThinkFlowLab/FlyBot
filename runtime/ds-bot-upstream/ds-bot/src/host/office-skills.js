// The ds-bot Office skills: `office` (the routing skill, preferred over the
// platform's own bundled router) and `office-tools` (the CLI that inspects,
// checks and edits Office packages). Registered when a `skills` service exists;
// the sub-fiber stays inactive where it does not, so the plugin runs the same
// in DSH Web, DSH Desktop and the desktop app.
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, sep } from 'node:path'
import { isSea } from 'node:sea'
import { fileURLToPath } from 'node:url'

const PROVIDER = 'ds-bot-office'
const FALLBACK_OFFICE_RANK = 650
const RANK = { office: 550, 'office-tools': 600 }
const ASSETS = join(dirname(fileURLToPath(import.meta.url)), '..', 'office', 'skills')
const CLI = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'office.js')
const hostRequire = createRequire(import.meta.url)

// DSH 0.3.0 collapsed `office-docx`/`office-pptx`/`office-xlsx` into a single `office`
// skill (rank 600) that also appends `## Python environment` (`load_workspace_dependencies`).
// Shadowing it at rank 550 would erase those instructions and point models at deleted format
// skills. Detect that layout across host/engine/runtime module roots and demote DS Bot's
// router to a rank-650 fallback when present.
export function hasSingleSkillDshOffice(resolvePkg, { ctx, env = process.env, argv1 = process.argv[1] } = {}) {
  const probeAssets = (pkgPath) => {
    if (typeof pkgPath !== 'string' || pkgPath === '') return undefined
    const assetsDir = join(dirname(pkgPath), 'assets')
    if (!existsSync(join(assetsDir, 'office', 'SKILL.md'))) return undefined
    return !existsSync(join(assetsDir, 'office-docx', 'SKILL.md'))
  }
  if (typeof resolvePkg === 'function') {
    try {
      return probeAssets(resolvePkg('@deepseek-ai/dsh-skill-office/package.json')) === true
    } catch {
      return false
    }
  }
  const resolvers = [hostRequire]
  const resolveAnchor = (raw) => {
    if (typeof raw !== 'string' || raw === '') return undefined
    let target = raw
    try { target = realpathSync(raw) } catch {}
    try {
      if (statSync(target).isDirectory()) return join(target, 'package.json')
    } catch {}
    return target
  }
  const basePaths = [
    resolveAnchor(argv1),
    typeof ctx?.loader?.baseDir === 'string' && ctx.loader.baseDir !== '' ? join(ctx.loader.baseDir, 'package.json') : undefined,
    typeof env?.DS_BOT_RUNTIME_DIR === 'string' && env.DS_BOT_RUNTIME_DIR !== '' ? join(env.DS_BOT_RUNTIME_DIR, 'package.json') : undefined,
  ].filter(Boolean)
  try {
    const llmUrl = import.meta.resolve('@deepseek-ai/dsh-llm')
    if (typeof llmUrl === 'string' && llmUrl.startsWith('file:')) {
      basePaths.push(fileURLToPath(llmUrl))
    }
  } catch {}
  for (const base of basePaths) {
    try { resolvers.push(createRequire(base)) } catch {}
  }
  for (const req of resolvers) {
    try {
      const verdict = probeAssets(req.resolve('@deepseek-ai/dsh-skill-office/package.json'))
      if (verdict !== undefined) return verdict
    } catch {}
    try {
      const toolsPkg = req.resolve('@deepseek-ai/dsh-tools/package.json')
      const sibling = join(dirname(toolsPkg), '..', 'dsh-skill-office', 'package.json')
      if (existsSync(sibling)) {
        const verdict = probeAssets(sibling)
        if (verdict !== undefined) return verdict
      }
    } catch {}
  }
  return false
}

function parseSkill(raw, path) {
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(raw)
  const metadata = frontmatter?.[1] ? Object.fromEntries(
    frontmatter[1].split('\n').map(line => /^(\w[\w-]*):\s*(.+)$/.exec(line.trim())?.slice(1) ?? []).filter(p => p.length === 2)) : {}
  if (typeof metadata.description !== 'string' || metadata.description.length === 0) {
    throw new Error(`${PROVIDER}: ${path} has no description`)
  }
  return { description: metadata.description, content: raw.slice(frontmatter[0].length).trim() }
}

// The payload Node is a plain interpreter and cannot read through an asar archive.
export function cliPath(manifest = CLI) {
  return manifest.replace(`${sep}app.asar${sep}`, `${sep}app.asar.unpacked${sep}`)
}

// Where the commands run: the app's Office payload when it shipped, plain Node
// hosts (DSH Web, a developer Node), or the workspace-dependencies tool's node.
export function officeNode(env = process.env) {
  const bundled = env.DS_BOT_OFFICE_NODE
  if (bundled !== undefined && existsSync(bundled)) return { node: bundled }
  if (process.versions.electron === undefined && !isSea()) return { node: process.execPath }
  return { node: undefined }
}

function runtimeBlock() {
  const cli = cliPath()
  const { node } = officeNode()
  const paths = node === undefined
    ? `The commands need a standalone Node. Call the \`load_workspace_dependencies\` tool and use its \`node\` value; if that tool is not in the catalog, these commands are unavailable here.`
    : `Run the commands as \`"${node}" "${cli}" …\` in Bash, or \`& "${node}" "${cli}" …\` in PowerShell.`
  return `\n\n## Office tools\n\n${JSON.stringify({ officeTools: { node, cli } }, undefined, 2)}\n\n${paths}`
}

function candidates({ singleSkillUpstream = false } = {}) {
  return Object.keys(RANK).map(skillName => {
    const directory = join(ASSETS, skillName)
    const locator = join(directory, 'SKILL.md')
    const { description } = parseSkill(readFileSync(locator, 'utf8'), locator)
    const rank = skillName === 'office' && singleSkillUpstream ? FALLBACK_OFFICE_RANK : RANK[skillName]
    return {
      name: skillName, description,
      invocation: { modelInvocable: true, userInvocable: true },
      provider: PROVIDER, source: 'bundled', rank,
      resourceBase: { kind: 'directory', path: directory.split(sep).join('/') },
      locator,
    }
  })
}

export function officeProvider(options = {}) {
  const singleSkillUpstream = options.singleSkillUpstream ?? hasSingleSkillDshOffice(undefined, { ctx: options.ctx })
  const all = candidates({ singleSkillUpstream })
  return {
    name: PROVIDER,
    list: () => Promise.resolve(all),
    async get(candidate) {
      const { description, content } = parseSkill(readFileSync(candidate.locator, 'utf8'), candidate.locator)
      return { ...candidate, description, content: content + (candidate.name === 'office-tools' ? runtimeBlock() : '') }
    },
  }
}

export function install(rt) {
  rt.ctx.inject?.({ skills: null }, ctx => ctx.skills.registerProvider(() => officeProvider({ ctx })))
}
