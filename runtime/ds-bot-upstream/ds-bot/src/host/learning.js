// Learning from work. After a long turn a Bot's chat is marked for review. When the
// team has been idle for a while, and at most every few hours, one background pass
// reads what was said since the last pass and asks whether it taught a skill worth
// keeping or a lasting project rule. Most work teaches nothing, so most passes
// propose nothing. A proposal waits as a card in the Bot's chat until approved, and
// declined changes are remembered so the same idea does not come back.
import { createHash, randomUUID } from 'node:crypto'
import { copyFileSync, existsSync, readFileSync } from 'node:fs'
import { access, mkdir, open, readFile, unlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { replaceFile, writeFileFlushed } from './files.js'
import { looksLikeKey, looksSecret, writtenIn } from './memory.js'
import { splitRef } from './text.js'
import { isLocalAgentRoute } from './local-agents/engines.js'
import { canBotEditCapability, validateCapabilityName } from './capabilities.js'
import { BUILTIN_CAPABILITIES } from './catalog-skills.js'
import { fenceQuotedText } from '../shared/quoted-text-fence.js'

export const LEARNING = {
  minTurnMs: 3 * 60_000,
  idleMs: 10 * 60_000,
  intervalMs: 12 * 60 * 60_000,
  retryMs: 15 * 60_000,
  tickMs: 60_000,
  readMs: 15_000,
  textMax: 24_000,
  userTextMax: 8_000,
  userLineMax: 2_000,
  botLineMax: 1_200,
  learnedMax: 5,
  descriptionMax: 300,
  contentMax: 8_000,
  declinedMax: 20,
  settledArchiveMax: 50,
  agentsFileMax: 16_000,
  agentsEditMax: 400,
  skillAgentsContextMax: 4_000,
  skillMemoryContextMax: 3_000,
}

const clip = (text, max) => (text.length > max ? `${text.slice(0, max)} […]` : text)
export const hashOf = text => createHash('sha256').update(String(text ?? '')).digest('hex').slice(0, 16)

// The answer of the review's model: one JSON object, perhaps in a code fence.
export function parseJson(text) {
  const raw = String(text ?? '').trim()
  // A skill's content may hold code fences of its own, so read the whole answer first
  // and fall back to a fenced block only when that fails.
  const fenced = /^```(?:json)?\s*([\s\S]*?)```\s*$/.exec(raw)?.[1]
  for (const candidate of [raw, fenced]) {
    if (candidate === undefined) continue
    const start = candidate.indexOf('{')
    const end = candidate.lastIndexOf('}')
    if (start === -1 || end < start) continue
    try {
      const value = JSON.parse(candidate.slice(start, end + 1))
      if (value && typeof value === 'object' && !Array.isArray(value)) return value
    } catch {}
  }
  return undefined
}

// ---------------------------------------------------------------------------
// The skill review.

export function skillSystem() {
  return [
    'You review a stretch of finished work by an AI Bot and decide whether it taught a skill worth keeping.',
    'A skill is a short document that a future Bot loads when a task of the same class comes up. Strong models already do most tasks well without one, so a weak, narrow, or redundant skill only adds noise. Default to "none": most work — even long, multi-step engineering or writing sessions — teaches nothing worth a skill. Answer "none" unless EVERY test below clearly passes.',
    '',
    'Tests:',
    '1. Reusable workflow: tasks of this class will come up again in later, different work, and the lesson is a concrete multi-step procedure, checklist, or strict output format — NOT a general communication style, personality preference, or single-feature spec.',
    '2. Missing knowledge: it gives constraints or context that a capable model does not have or gets wrong: requirements and corrections the user stated, project or tool conventions found by trial and error, pitfalls that cost time, how this user wants the result checked or delivered. General know-how fails, and so does anything that reading the code or the docs shows at once.',
    '3. Earned: the work clearly shows it through explicit user correction or instruction for future tasks, or a non-obvious workaround proved after one that failed. Never invent rules the work did not show.',
    '4. Not already covered: no listed skill, project AGENTS.md, or saved memory entry already says it. If AGENTS.md or memory already holds the rule, or it is a general preference/fact better kept in memory or AGENTS.md, answer "none".',
    '5. High bar for updates: when a learned skill of this Bot covers the class, ONLY propose "update" if this work clearly proved that skill is factually wrong, outdated, or missing a mandatory step that caused a real user correction for future tasks of that class. Never propose an update for cosmetic rewording, minor polish, or a one-off tweak asked only for this task ("this time also check X").',
    '',
    'Never put in a skill: one-off facts, task progress, feature/UI specs for one screen, file lists, dates, version, pull request or issue numbers, pasted errors or logs, facts or general style preferences about the user (memory keeps those), project-wide rules already in AGENTS.md, or keys, passwords, and tokens.',
    'Write rules that stand alone, not the story of this work: a reason says why the rule matters, never when or how it was broken ("the user corrected this before", "version 1.2 missed it"). Examples must be general: do not name the files, functions, values, or fixes that this work happened to touch, not even as an example, and write a placeholder such as `<file>:<line>` instead; name something only when the rule is about it, such as a check the user wants run.',
    '',
    'Form:',
    '- name: the class of task, lowercase letters, digits, and single hyphens, 32 characters at most, e.g. "release-checks", never "fix-login-bug".',
    '- description: one sentence, 200 characters at most, that says when to use the skill. Be concrete about the trigger.',
    '- content: Markdown, 600 words at most. The rules as short imperative lines, each with a brief reason when it is not obvious; numbered steps only where order matters; how to check the work is done. Keep what is still true when you update, and remove what the work showed to be wrong.',
    '',
    'Answer with one JSON object only, one of:',
    '{"action":"none","reason":"<one sentence>"}',
    '{"action":"create","name":"…","description":"…","content":"…","why":"<one sentence: what in this work shows the skill is needed>"}',
    '{"action":"update","name":"<a learned skill listed>","description":"…","content":"<the whole new content>","why":"<one sentence>"}',
  ].join('\n')
}

// `learned`: this Bot's editable learned skills, in full. `learnedCount`: total learned
// skills counting toward `limit` (including shared ones that cannot be updated directly).
// `library`: every other skill on the team, by name and description. `declined`: proposals the user turned down.
// `agentsMd` and `memoryLines`: already-loaded rules that a skill must not duplicate.
export function skillRequest({ bot, lines, learned = [], learnedCount = learned.length, library = [], declined = [], agentsMd, memoryLines = [], language, limit = LEARNING.learnedMax }) {
  const parts = [`The Bot: ${bot.name}${bot.role ? `, ${bot.role}` : ''}.`]
  parts.push(learned.length === 0
    ? (learnedCount === 0
      ? 'This Bot has no learned skills yet.'
      : `This Bot has ${learnedCount} of ${limit} learned skills${learnedCount >= limit ? ' (at the limit)' : ''}, none of which this Bot can edit directly.`)
    : `This Bot's learned skills (${learnedCount} of ${limit}${learnedCount >= limit ? '; at the limit, only update one' : ''}):\n${learned.map(skill => `<skill name="${skill.name}">\ndescription: ${skill.description}\n${skill.content}\n</skill>`).join('\n')}`)
  if (library.length > 0) parts.push(`Other skills on the team:\n${library.map(skill => `- ${skill.name}: ${skill.description}`).join('\n')}`)
  if (typeof agentsMd === 'string' && agentsMd.trim() !== '') {
    parts.push(`Project AGENTS.md (already read on every task; do not duplicate its rules in a skill):\n${fenceQuotedText(clip(agentsMd.trim(), LEARNING.skillAgentsContextMax), 'agents-md')}`)
  }
  if (Array.isArray(memoryLines) && memoryLines.length > 0) {
    const joined = memoryLines.map(entry => `- ${entry}`).join('\n')
    parts.push(`Already saved in this Bot's memory (do not duplicate into a skill):\n${fenceQuotedText(clip(joined, LEARNING.skillMemoryContextMax), 'saved-memory')}`)
  }
  if (declined.length > 0) parts.push(`Proposals the user declined. Do not propose them again unless this work shows something new:\n${declined.map(entry => `- ${entry.name}: ${entry.description}`).join('\n')}`)
  if (language) parts.push(`Write the description and the content in ${language}.`)
  parts.push(`The work, oldest first (column-0 "User:" lines are the user's own words):\n${fenceQuotedText(lines.join('\n'), 'work')}`)
  return parts.join('\n\n')
}

export function agentsSystem() {
  return [
    'You review a stretch of finished work that AI Bots did in one project folder, and decide whether the project\'s AGENTS.md should change.',
    'Every agent that works in this folder reads AGENTS.md at the start of every task. So each line costs attention on every task: a file that is short and current helps; a long or stale one hurts. Default to "none": most work should change nothing. Answer "none" unless a change clearly passes every test below.',
    '',
    'What belongs in AGENTS.md:',
    '- How the user wants agents to work here: requirements, rules, and corrections the user stated, especially ones the user had to repeat.',
    '- How the user wants to be talked to: language, length, format, what to report.',
    '- Things to always do and never do in this project, with a short reason when it is not obvious.',
    '- Project facts an agent needs on almost every task and cannot see at once from the code: the command that checks the work, a folder that must not be touched, a step that must come before a commit or a push.',
    '',
    'Tests for each change:',
    '1. Almost every task: the rule matters to most future work in this folder, not to one kind of task or one feature/screen. A procedure for one kind of task belongs in a skill, and a feature/UI design choice belongs in code or docs, not here.',
    '2. Earned: the work shows it. The user said it, or repeated it, or corrected an agent, or the same problem came back. Never invent rules the work did not show.',
    '3. Not obvious: a capable agent would not do it anyway, and reading the code or the docs does not show it at once.',
    '4. Lasting: still true next month. Never add task progress, feature specs, plans, sprint/release instructions, debugging incidents, dates, versions, pull request or issue numbers, file lists, pasted errors or logs, or keys, passwords, and tokens.',
    '5. Not already said: if the file already says it in substance, change nothing — never rewrite lines for minor phrasing tweaks; if the file says it unclearly or partly, replace that line instead of adding one.',
    '',
    'Also remove or fix lines the work shows to be wrong or outdated, such as a rule the user reversed, and merge lines that say the same thing. Do not remove a line only because this work did not use it. Keep the user\'s own words and the file\'s language and style; do not rewrite lines that are fine.',
    '',
    'Answer with one JSON object only, one of:',
    '{"action":"none","reason":"<one sentence>"}',
    '{"action":"edit","edits":[<1 to 3 edits>]}',
    'Each edit is one of:',
    '{"op":"add","after":"<an exact whole line of the file to add below, or empty for the end>","text":"<the new line or lines>","why":"<one sentence: what in this work shows it>"}',
    '{"op":"replace","old":"<exact text of the file, one or more whole lines>","text":"<the new text>","why":"…"}',
    '{"op":"remove","old":"<exact text of the file, one or more whole lines>","why":"…"}',
    'Write new lines in the form the file already uses, such as "- " bullets under the right heading.',
  ].join('\n')
}

// The folder, its AGENTS.md, declined edits, and work.
export function agentsRequest({ folder, current, lines, declined = [], language }) {
  const parts = [`Project folder: ${folder}`]
  parts.push(current === undefined ? 'There is no AGENTS.md yet.' : `Current AGENTS.md:\n\`\`\`md\n${current}\n\`\`\``)
  const turnedDown = declined.filter(entry => entry.kind === 'agents' && entry.folder === folder)
    .flatMap(entry => entry.edits ?? [])
    .map(edit => `- ${edit.op}: ${clip(edit.text || edit.old || '', 200)}`)
  if (turnedDown.length > 0) parts.push(`Changes the user turned down before; do not propose them again:\n${turnedDown.join('\n')}`)
  if (language) parts.push(`The user writes in ${language}.`)
  parts.push(`The work, oldest first (column-0 "User:" lines are the user's own words):\n${fenceQuotedText(lines.join('\n'), 'work')}`)
  return parts.join('\n\n')
}

// What keeps a proposal from the user, or undefined when it may be shown.
// `skills`: the team's skills by name; `learned`: names this Bot learned.
// Skills often talk about code such as `password == input`; read keys everywhere, but
// password wording only outside code.
const holdsSecret = text => looksLikeKey(text) || looksSecret(text.replace(/```[\s\S]*?```/g, ' ').replace(/`[^`\n]*`/g, ' '))

const textOf = value => typeof value === 'string' ? value : ''
const lineBlock = value => value.split(/\r?\n/)
const occurrences = (lines, block) => {
  const found = []
  for (let at = 0; at <= lines.length - block.length; at += 1) {
    if (block.every((line, index) => lines[at + index] === line)) found.push(at)
  }
  return found
}

export function withoutReviewedAgentsRecords(records, reviewedOrders) {
  const reviewed = new Set(reviewedOrders)
  return records.filter(record => !reviewed.has(record.order))
}

export function applyEdits(current, edits) {
  let text = current ?? ''
  let newline = text.includes('\r\n') ? '\r\n' : '\n'
  let trailing = text.endsWith('\n')
  let lines = text === '' ? [] : text.split(/\r?\n/)
  if (trailing) lines.pop()
  for (const edit of edits) {
    if (!['add', 'replace', 'remove'].includes(edit.op)) throw new Error('unknown edit operation')
    if (edit.op === 'add') {
      const added = lineBlock(textOf(edit.text))
      const after = textOf(edit.after)
      if (current === undefined && after !== '') throw new Error('a new AGENTS.md can only add at the end')
      if (!text) {
        lines = added
        trailing = true
      } else if (!after) {
        lines.push(...added)
        trailing = true
      } else {
        const positions = occurrences(lines, [after])
        if (positions.length !== 1) throw new Error('the add anchor must occur once as a whole line')
        const at = positions[0]
        lines.splice(at + 1, 0, ...added)
      }
    } else {
      const old = lineBlock(textOf(edit.old))
      if (current === undefined) throw new Error('a new AGENTS.md can only add lines')
      const positions = occurrences(lines, old)
      if (positions.length !== 1) throw new Error('the old text must occur once as whole lines')
      const at = positions[0]
      const replacement = edit.op === 'replace' ? lineBlock(textOf(edit.text)) : []
      lines.splice(at, old.length, ...replacement)
    }
    text = lines.join(newline) + (trailing && lines.length > 0 ? newline : '')
    newline = text.includes('\r\n') ? '\r\n' : '\n'
    trailing = text.endsWith('\n')
    lines = text === '' ? [] : text.split(/\r?\n/)
    if (trailing) lines.pop()
  }
  return text
}

// The review's answer as a proposal. A single edit written as the answer itself, with
// its operation as the action, is that edit; a replacement with no text removes; lines
// one edit names that stand apart in the file, each once, are one edit each.
export function agentsAnswer(reply, current) {
  let answer = parseJson(reply)
  if (['add', 'replace', 'remove'].includes(answer?.action)) {
    const { action, ...edit } = answer
    answer = { action: 'edit', edits: [{ op: action, ...edit }] }
  }
  if (!Array.isArray(answer?.edits)) return answer
  const lines = lineBlock(current ?? '')
  const apart = edit => {
    if (edit?.op !== 'replace' && edit?.op !== 'remove') return [edit]
    const old = lineBlock(textOf(edit.old))
    const text = lineBlock(textOf(edit.text))
    if (old.length < 2 || occurrences(lines, old).length > 0 || old.some(line => occurrences(lines, [line]).length !== 1)) return [edit]
    if (edit.op === 'replace' && text.length !== old.length) return [edit]
    return old.map((line, index) => ({ ...edit, old: line, ...(edit.op === 'replace' ? { text: text[index] } : {}) }))
  }
  const removes = edit => {
    const { text, ...rest } = edit
    return { ...rest, op: 'remove' }
  }
  const edits = answer.edits.map(edit => edit?.op === 'replace' && textOf(edit.text).trim() === '' ? removes(edit) : edit)
  return { ...answer, edits: edits.flatMap(apart) }
}

export function agentsProblem(proposal, current) {
  if (proposal === undefined) return 'the answer is not a JSON object'
  if (proposal.action === 'none') return undefined
  if (proposal.action !== 'edit') return `unknown action ${String(proposal.action)}`
  if (!Array.isArray(proposal.edits) || proposal.edits.length < 1 || proposal.edits.length > 3) return 'an edit needs 1 to 3 changes'
  const initial = current ?? ''
  let result = initial
  for (const edit of proposal.edits) {
    if (!edit || !['add', 'replace', 'remove'].includes(edit.op)) return 'unknown edit operation'
    const text = textOf(edit.text)
    const old = textOf(edit.old)
    const after = textOf(edit.after)
    const why = textOf(edit.why)
    if (why.trim() === '') return 'each edit needs a reason'
    if (edit.op !== 'remove' && text === '') return 'an add or replacement needs text'
    if (text.length > LEARNING.agentsEditMax) return `edit text must have at most ${LEARNING.agentsEditMax} characters`
    if (holdsSecret(text) || holdsSecret(why)) return 'it looks like it holds a secret'
    if (/#\d{2,}|\b\d{4}-\d{2}-\d{2}\b|\bv\d+\.\d+/u.test(text)) return 'the edit contains a task number, date, or version'
    const lines = lineBlock(result)
    if (edit.op === 'add') {
      if (typeof edit.after !== 'string') return 'an add needs an anchor'
      if (current === undefined && after !== '') return 'a new AGENTS.md can only add at the end'
      if (after !== '' && (after.includes('\n') || occurrences(lines, [after]).length !== 1)) return 'the add anchor must be one exact whole line'
    } else {
      if (current === undefined) return 'a new AGENTS.md can only add lines'
      if (old === '' || old.startsWith('\n') || old.endsWith('\n') || occurrences(lines, lineBlock(old)).length !== 1) return 'the old text must occur exactly once as whole lines'
    }
    result = applyEdits(result, [edit])
  }
  if (result.length > Math.max(initial.length + 800, 4_000)) return 'the resulting AGENTS.md is too large'
  if (result === initial) return 'the edits change nothing'
  return undefined
}

export function skillProblem(proposal, { skills, learned, editable, limit = LEARNING.learnedMax }) {
  if (proposal === undefined) return 'the answer is not a JSON object'
  const { action } = proposal
  if (action === 'none') return undefined
  if (action !== 'create' && action !== 'update') return `unknown action ${String(action)}`
  let name
  try {
    name = validateCapabilityName(proposal.name)
  } catch (error) {
    return error.message
  }
  const description = typeof proposal.description === 'string' ? proposal.description.trim() : ''
  const content = typeof proposal.content === 'string' ? proposal.content.trim() : ''
  const why = typeof proposal.why === 'string' ? proposal.why.trim() : ''
  if (description === '' || description.length > LEARNING.descriptionMax) return `the description must have 1 to ${LEARNING.descriptionMax} characters`
  if (content === '' || content.length > LEARNING.contentMax) return `the content must have 1 to ${LEARNING.contentMax} characters`
  if (holdsSecret(description) || holdsSecret(content) || holdsSecret(why)) return 'it looks like it holds a secret'
  const existing = Object.hasOwn(skills, name) ? skills[name] : undefined
  if (action === 'create') {
    if (existing !== undefined) return `${name} already exists`
    if (Object.hasOwn(BUILTIN_CAPABILITIES, name)) return `${name} is a built-in DS Bot capability`
    if (learned.length >= limit) return `the Bot already keeps ${limit} learned skills`
  } else {
    if (existing === undefined || existing.kind !== 'skill' || !learned.includes(name)) return `${name} is not a learned skill of this Bot`
    // Re-validated against live team state at review time: a skill another Bot came to
    // use cannot be written by this Bot, so its update card could never be approved (#3294).
    if (editable !== undefined && !editable(name)) return `this Bot is not allowed to change ${name}`
    if (existing.content.trim() === content && existing.description.trim() === description) return 'the update changes nothing'
  }
  return undefined
}

// ---------------------------------------------------------------------------

export function install(rt) {
  const { ctx, config, home, state } = rt
  const settings = { ...LEARNING, ...(config.learningTimes ?? {}) }
  const available = config.learning !== false && config.memory !== false
  const enabled = () => available && state.prefs?.learning !== false
  const view = () => ({})
  if (!available) {
    Object.assign(rt, {
      learningView: view, learningSettledView: view,
      learningEnabled: () => false, learningAvailable: () => false, learningChanged: () => {},
      learningEndpoint: async () => { throw new Error('Learning is turned off on this host') },
      learningRun: async () => 0, learningDue: () => false,
    })
    return
  }

  const root = join(home, 'learning')
  const path = join(root, 'state.json')
  // `pending`: Bot id → chats with a long turn since the last pass. `agentsPending`:
  // folder → queued work waiting for AGENTS.md review. `cursors`: newest line read.
  // `proposals`: waiting for the user, by id. `settled`: answered ones, by id, with
  // the outcome; their cards stay in the chat part they were answered in.
  // `learned`: skill names learned by Bot.
  let saved
  let stuck
  let warnedStuck = false
  const data = () => {
    if (saved !== undefined) return saved
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8'))
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('learning state is not a JSON object')
      }
      saved = parsed
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        stuck = error?.message ?? String(error)
        rt.warn('ds-bot: unreadable learning state %s: %s', path, stuck)
        if (rt.readOnly() === undefined && existsSync(path)) {
          const backup = `${path}.broken-${Date.now()}`
          try {
            copyFileSync(path, backup)
            rt.warn('ds-bot: backed up unreadable learning state to %s', backup)
          } catch { /* best-effort backup */ }
        }
      }
      saved = {}
    }
    saved.pending ??= {}
    saved.cursors ??= {}
    saved.proposals ??= {}
    saved.settled ??= {}
    saved.declined ??= []
    saved.learned ??= {}
    saved.agentsPending ??= {}
    return saved
  }
  // Trims bulky full-text content from settled proposals that are no longer shown in a
  // Bot's current chat part (and removes full AGENTS.md copies immediately since the card
  // renders from `edits`), keeping state.json bounded over long lifetimes.
  const trimSettledEntry = (entry, keepSkillContent) => {
    if (entry === null || typeof entry !== 'object') return entry
    if (entry.kind === 'agents') {
      const { content: _content, ...rest } = entry
      return rest
    }
    if (keepSkillContent) return entry
    const { content: _content, previous: _previous, ...rest } = entry
    return rest
  }
  function pruneSettled(store) {
    const archived = []
    for (const [id, entry] of Object.entries(store.settled)) {
      if (entry === null || typeof entry !== 'object' || rt.botOf(entry.botId) === undefined) {
        delete store.settled[id]
        continue
      }
      const inCurrent = entry.sessionId === rt.chatOf(entry.botId)
      store.settled[id] = trimSettledEntry(entry, inCurrent)
      if (!inCurrent) archived.push([id, entry.settledAt ?? entry.at ?? 0])
    }
    if (archived.length > settings.settledArchiveMax) {
      archived.sort((a, b) => a[1] - b[1])
      for (const [id] of archived.slice(0, archived.length - settings.settledArchiveMax)) {
        delete store.settled[id]
      }
    }
  }
  let stopped = false
  let writing = Promise.resolve()
  const persist = () => {
    if (stopped) return writing
    if (stuck !== undefined) {
      if (!warnedStuck) {
        warnedStuck = true
        rt.warn('ds-bot: refusing to overwrite unreadable learning state %s (%s)', path, stuck)
      }
      return writing
    }
    const text = JSON.stringify(data(), null, 1)
    writing = writing.then(async () => {
      await mkdir(dirname(path), { recursive: true })
      const temp = `${path}.${process.pid}.${randomUUID()}.tmp`
      try {
        await writeFileFlushed(temp, text, 'utf8')
        await replaceFile(temp, path)
      } catch (error) {
        await unlink(temp).catch(() => {})
        throw error
      }
    }).catch(error => rt.warn('ds-bot: saving the learning state failed: %s', error?.message ?? error))
    return writing
  }

  // A turn in a Bot's own chat that ran long marks the chat for the next pass.
  // Group background tasks belong to their group, not the Bot's own chat.
  const started = new Map()
  const noted = new Map()
  let lastActivity = Date.now()
  ctx.on('agent/status', ({ agent, status }) => {
    if (!enabled() || stopped || stuck !== undefined) return
    const id = agent?.id
    if (id === undefined || !rt.isBotSession(id)) return
    lastActivity = Date.now()
    if (rt.taskOwners?.get(id)?.roomId !== undefined) return
    if (status !== 'idle') {
      if (!started.has(id)) started.set(id, Date.now())
      return
    }
    const since = started.get(id)
    started.delete(id)
    const botId = rt.chatOwners.get(id)
    if (since === undefined || botId === undefined || Date.now() - since < settings.minTurnMs) return
    const pending = data().pending
    pending[botId] = [...new Set([...(pending[botId] ?? []), id])]
    noted.set(id, (noted.get(id) ?? 0) + 1)
    void persist()
  })

  // Neutralize embedded line breaks and leading `User:` inside non-owner lines so no
  // Bot reply, relay, or echoed external text can impersonate a column-0 owner line.
  const indentContinuations = text => String(text ?? '').replace(/\r\n?|\n|\u2028|\u2029/g, '\n  ')
  const formatLine = (line) => {
    const owner = line.who === 'user'
    if (owner) return { owner: true, text: clip(String(line.text ?? ''), settings.userLineMax) }
    const raw = String(line.text ?? '')
    const prefixed = /^\s*user\s*:/i.test(raw) ? `[Bot] ${raw}` : raw
    return { owner: false, text: indentContinuations(clip(prefixed, settings.botLineMax)) }
  }
  const isOwnerRecord = item => (typeof item?.owner === 'boolean' ? item.owner : String(item?.text ?? '').startsWith('User: '))
  const hasOwnerRecord = records => records.some(isOwnerRecord)
  const ownerBodies = records => records.filter(isOwnerRecord).map(item => String(item.text ?? '').replace(/^User:\s*/i, ''))

  // After the text budget, keep scanning to the cursor for user corrections.
  // Untrusted external channel lines (`im:`, `api:`, cross-Bot `imOrigin` relays) are
  // skipped so they cannot launder instructions into skills or AGENTS.md while still
  // advancing the cursor.
  async function linesSince(sessionId, signal) {
    const cursor = data().cursors[sessionId]
    const keptRecords = []
    const userRecords = []
    let used = 0
    let userUsed = 0
    let overBudget = false
    let through
    const timeout = AbortSignal.timeout(settings.readMs)
    const readSignal = signal === undefined ? timeout : AbortSignal.any([signal, timeout])
    const pages = cursor === undefined ? 20 : Infinity
    for await (const line of rt.partLines(sessionId, readSignal, { pages, trackExternal: true, sinceSeq: cursor })) {
      if (Number.isInteger(line.seq)) through = through === undefined ? line.seq : Math.max(through, line.seq)
      if (cursor !== undefined && line.seq <= cursor) continue
      if (line.external === true) continue
      const formatted = formatLine(line)
      if (!overBudget && used + formatted.text.length <= settings.textMax) {
        keptRecords.push({ text: formatted.text, owner: formatted.owner, time: line.time })
        used += formatted.text.length
        continue
      }
      overBudget = true
      if (formatted.owner && userUsed + formatted.text.length <= settings.userTextMax) {
        userRecords.push({ text: formatted.text, owner: true, time: line.time })
        userUsed += formatted.text.length
      }
    }
    const work = [...keptRecords, ...userRecords].reverse()
    return { work, through }
  }

  // Local-agent Bots strip DSH's skill-catalog and never expose DSH's runtime skill
  // loader, so proposing or updating DS Bot runtime skills for them has zero effect.
  function isLocalAgentBot(bot) {
    if (rt.localAgentOf?.(bot) !== undefined) return true
    const ref = bot?.model || bot?.appliedModel
    const provider = splitRef(ref)?.provider
    return provider !== undefined && (rt.isLocalAgentRoute?.(provider) === true || isLocalAgentRoute(provider))
  }

  const skillsOf = () => Object.fromEntries(Object.entries(state.capabilities?.items ?? {}).filter(([, item]) => item.kind === 'skill'))
  const learnedOf = bot => (data().learned[bot.id] ?? []).filter(name => skillsOf()[name] !== undefined && (bot.capabilities ?? []).includes(name))
  const waitingFor = botId => Object.values(data().proposals).filter(entry => entry.botId === botId)

  async function reviewSkill(bot, records, { agentsMd, memoryLines = [], signal } = {}) {
    const skills = skillsOf()
    const learned = learnedOf(bot)
    const editable = name => canBotEditCapability({
      isMain: id => rt.isMain?.(id) === true,
      bots: state.bots,
      savedItems: state.capabilities?.items,
    }, name, bot.id)
    // A learned skill this Bot cannot write (another Bot uses it directly or through a
    // pack, or it is no longer this Bot's own) never leaves the learned list: it still
    // belongs to the Bot and counts toward its limit. But it is not an update candidate,
    // because approving its card would throw at write time and stall every later pass
    // (#3294). The request lists it among the team's other skills instead, so the review
    // still knows the class is covered; validation below re-checks permission against
    // live state in case the model proposes an update anyway.
    const updatable = learned.filter(editable)
    const library = Object.values(skills).filter(item => !updatable.includes(item.name)).map(item => ({ name: item.name, description: item.description }))
    const text = skillRequest({
      bot,
      lines: records.map(item => item.text),
      learned: updatable.map(name => skills[name]),
      learnedCount: learned.length,
      library,
      declined: data().declined.filter(entry => entry.kind !== 'agents'),
      agentsMd,
      memoryLines,
      language: writtenIn(ownerBodies(records), rt.uiLanguage?.()),
      limit: settings.learnedMax,
    })
    const reply = await rt.botShot(bot, skillSystem(), text, { sessionId: rt.chatOf(bot.id), kind: 'memory', cacheKey: `mem-learn-skill:${bot.id}` }, { signal })
    const proposal = parseJson(reply)
    if (['description', 'content', 'why'].some(key => {
      const value = proposal?.[key]
      return typeof value === 'string' && rt.redactSecrets(value) !== value
    })) {
      rt.warn('ds-bot: the skill review of %s proposed content containing a saved secret', bot.name)
      return undefined
    }
    const problem = skillProblem(proposal, { skills, learned, editable, limit: settings.learnedMax })
    if (problem !== undefined) {
      rt.warn('ds-bot: the skill review of %s proposed nothing usable: %s', bot.name, problem)
      return undefined
    }
    if (proposal.action === 'none') return undefined
    const name = proposal.name.trim()
    const previous = proposal.action === 'update' ? skills[name] : undefined
    return {
      id: randomUUID(),
      kind: 'skill',
      action: proposal.action,
      botId: bot.id,
      at: Date.now(),
      name,
      description: proposal.description.trim(),
      content: proposal.content.trim(),
      why: typeof proposal.why === 'string' ? clip(proposal.why.trim(), 300) : '',
      ...(previous ? {
        previous: { description: previous.description, content: previous.content },
        base: hashOf(`${previous.description}\n${previous.content}`),
      } : {}),
    }
  }

  async function reviewAgents(bot, folder, current, records, { signal } = {}) {
    const language = writtenIn(ownerBodies(records), rt.uiLanguage?.())
    const request = agentsRequest({ folder, current, lines: records.map(item => item.text), declined: data().declined, language })
    const reply = await rt.botShot(bot, agentsSystem(), request, { sessionId: rt.chatOf(bot.id), kind: 'memory', cacheKey: `mem-learn-agents:${bot.id}` }, { signal })
    const answer = agentsAnswer(reply, current)
    if (answer === undefined || answer === null || typeof answer !== 'object') throw new Error('the answer is not a JSON object')
    if (Array.isArray(answer.edits) && answer.edits.some(edit => [edit?.text, edit?.why].some(value => typeof value === 'string' && rt.redactSecrets(value) !== value))) {
      rt.warn('ds-bot: the AGENTS.md review of %s proposed content containing a saved secret', bot.name)
      return undefined
    }
    const problem = agentsProblem(answer, current)
    if (problem !== undefined) {
      if (answer?.action !== 'none') rt.warn('ds-bot: the AGENTS.md review of %s proposed nothing usable: %s', bot.name, problem)
      return undefined
    }
    if (answer.action === 'none') return undefined
    const content = applyEdits(current, answer.edits)
    return {
      id: randomUUID(),
      kind: 'agents',
      botId: bot.id,
      at: Date.now(),
      folder,
      path: join(folder, 'AGENTS.md'),
      base: hashOf(current ?? ''),
      exists: current !== undefined,
      edits: answer.edits.map(edit => ({ ...edit, text: textOf(edit.text), old: textOf(edit.old), why: textOf(edit.why) })),
      content,
    }
  }

  const exists = async path => {
    try { await access(path); return true } catch { return false }
  }
  async function agentsFile(folder) {
    const path = join(folder, 'AGENTS.md')
    try {
      const content = await readFile(path, 'utf8')
      return content.length <= LEARNING.agentsFileMax ? content : undefined
    } catch (error) {
      if (error?.code === 'ENOENT') return undefined
      throw error
    }
  }

  // Read-only bounded preview of AGENTS.md for skill deduplication so projects with
  // large (>16 KB) AGENTS.md files still prevent duplicate skill proposals.
  // Allocates up to 4 bytes per UTF-8 code unit so CJK files retain full context budget.
  async function agentsPreview(folder) {
    const path = join(folder, 'AGENTS.md')
    let fh
    try {
      fh = await open(path, 'r')
      const buf = Buffer.alloc(LEARNING.skillAgentsContextMax * 4)
      const { bytesRead } = await fh.read(buf, 0, buf.length, 0)
      if (bytesRead <= 0) return undefined
      return buf.subarray(0, bytesRead).toString('utf8')
    } catch {
      return undefined
    } finally {
      await fh?.close().catch(() => {})
    }
  }

  function queueAgentsWork(folder, bot, records) {
    if (records.length === 0) return
    const queue = data().agentsPending[folder] ??= { botId: bot.id, records: [] }
    if (rt.botOf(queue.botId) === undefined) queue.botId = bot.id
    queue.records ??= []
    let order = queue.records.reduce((max, item) => Math.max(max, item.order ?? 0), -1) + 1
    for (const item of records) queue.records.push({ botId: bot.id, text: item.text, owner: item.owner === true, time: item.time, order: order++ })
    const max = settings.textMax + settings.userTextMax
    let size = queue.records.reduce((sum, item) => sum + item.text.length, 0)
    const removed = new Set()
    const oldest = [...queue.records].sort((a, b) => (a.time ?? 0) - (b.time ?? 0) || a.order - b.order)
    for (const item of oldest) {
      if (size <= max) break
      if (isOwnerRecord(item)) continue
      removed.add(item)
      size -= item.text.length
    }
    for (const item of oldest) {
      if (size <= max) break
      if (!isOwnerRecord(item)) continue
      removed.add(item)
      size -= item.text.length
    }
    if (removed.size > 0) queue.records = queue.records.filter(item => !removed.has(item))
    if (queue.records.length === 0) delete data().agentsPending[folder]
  }

  async function resolveProjectFolder(sessionId) {
    const reported = rt.readSessionFolder !== undefined
      ? await rt.readSessionFolder(sessionId)
      : rt.sessionFolder((await rt.resolveAgent(sessionId)).session)
    if (!reported) return undefined
    const folder = await rt.real(reported)
    try { await rt.workFolder(folder) } catch { return undefined }
    if (!await exists(join(folder, '.git')) && !await exists(join(folder, 'AGENTS.md'))) return undefined
    return folder
  }

  // One pass over every Bot with a long turn since the last one. A Bot with a
  // proposal still waiting is skipped: its chat is read again in the next pass.
  let running
  let failedRunUntil = 0
  let passController = new AbortController()
  let generation = 0
  async function run() {
    if (!enabled() || stopped || stuck !== undefined) return 0
    if (running) return running
    const passGen = generation
    const signal = passController.signal
    const active = () => !stopped && enabled() && passGen === generation && !signal.aborted
    running = (async () => {
      const store = data()
      if (!active() || stuck !== undefined) return 0
      let made = 0
      let succeeded = 0
      let failed = 0
      for (const [botId, pendingSessions] of Object.entries(store.pending)) {
        if (!active()) break
        const bot = rt.botOf(botId)
        if (bot === undefined) {
          delete store.pending[botId]
          continue
        }
        if (waitingFor(botId).length > 0) continue
        const sessions = [...pendingSessions]
        const notedAtStart = new Map(sessions.map(sessionId => [sessionId, noted.get(sessionId)]))
        try {
          const read = []
          for (const sessionId of sessions) read.push({ sessionId, ...await linesSince(sessionId, signal) })
          if (stopped) return made
          if (!active()) break
          const records = read.flatMap(entry => entry.work)
          const ownerSpoke = hasOwnerRecord(records)
          const skipSkill = !ownerSpoke || isLocalAgentBot(bot)
          // Best-effort project folder lookup shared by skill deduplication (AGENTS.md)
          // and AGENTS.md queuing; a folder lookup failure must never block skill review.
          const resolvedFolders = new Map()
          if (ownerSpoke && (!skipSkill || config.agentsMd !== false)) {
            for (const entry of read) {
              try {
                const folder = await resolveProjectFolder(entry.sessionId)
                if (folder !== undefined) resolvedFolders.set(entry.sessionId, folder)
              } catch (error) {
                if (config.agentsMd !== false) {
                  rt.warn('ds-bot: the AGENTS.md folder lookup for %s failed: %s', entry.sessionId, error?.message ?? error)
                }
              }
            }
          }
          if (stopped) return made
          if (!active()) break
          let proposal
          if (!skipSkill) {
            let agentsMd
            for (const folder of new Set(resolvedFolders.values())) {
              agentsMd = await agentsPreview(folder)
              if (agentsMd !== undefined) break
            }
            const memoryLines = typeof rt.learningMemoryLines === 'function'
              ? await rt.learningMemoryLines(bot.id, settings.skillMemoryContextMax).catch(() => [])
              : []
            if (stopped) return made
            if (!active()) break
            proposal = await reviewSkill(bot, records, { agentsMd, memoryLines, signal })
            if (stopped) return made
            if (!active()) break
            succeeded += 1
          }
          if (proposal !== undefined) {
            store.proposals[proposal.id] = proposal
            rt.inboxChanged?.()
            made += 1
          }
          if (config.agentsMd !== false) {
            for (const entry of read) {
              const folder = resolvedFolders.get(entry.sessionId)
              if (folder === undefined) continue
              if (!hasOwnerRecord(entry.work ?? [])) continue
              queueAgentsWork(folder, bot, entry.work ?? [])
            }
          }
          for (const entry of read) if (entry.through !== undefined) store.cursors[entry.sessionId] = entry.through
          const remaining = (store.pending[botId] ?? []).filter(sessionId =>
            !notedAtStart.has(sessionId) || noted.get(sessionId) !== notedAtStart.get(sessionId))
          if (remaining.length === 0) delete store.pending[botId]
          else store.pending[botId] = remaining
        } catch (error) {
          if (!active()) break
          failed += 1
          rt.warn('ds-bot: the learning review of %s failed: %s', bot.name, error?.message ?? error)
          continue
        }
      }
      if (config.agentsMd !== false && active()) {
        for (const [folder, group] of Object.entries(store.agentsPending)) {
          if (!active()) break
          let bot = rt.botOf(group.botId)
          if (bot === undefined) {
            const contributor = group.records.find(item => rt.botOf(item.botId) !== undefined)
            if (contributor === undefined) {
              delete store.agentsPending[folder]
              continue
            }
            group.botId = contributor.botId
            bot = rt.botOf(group.botId)
          }
          if (Object.values(store.proposals).some(entry => entry.kind === 'agents' && entry.folder === folder)) continue
          try {
            const reviewRecords = [...group.records]
            const reviewedOrders = reviewRecords.map(item => item.order)
            const current = await agentsFile(folder)
            if (stopped) return made
            if (!active()) break
            if (current === undefined && await exists(join(folder, 'AGENTS.md'))) continue
            const selected = []
            let used = 0
            let userUsed = 0
            let overBudget = false
            for (const item of reviewRecords.sort((a, b) => (a.time ?? 0) - (b.time ?? 0) || a.order - b.order)) {
              if (!overBudget && used + item.text.length <= settings.textMax) {
                selected.push(item)
                used += item.text.length
                continue
              }
              overBudget = true
              if (isOwnerRecord(item) && userUsed + item.text.length <= settings.userTextMax) {
                selected.push(item)
                userUsed += item.text.length
              }
            }
            if (!hasOwnerRecord(selected)) {
              const queue = store.agentsPending[folder]
              if (queue) {
                queue.records = withoutReviewedAgentsRecords(queue.records ?? [], reviewedOrders)
                if (queue.records.length === 0) delete store.agentsPending[folder]
              }
              continue
            }
            const proposal = await reviewAgents(bot, folder, current, selected, { signal })
            if (stopped) return made
            if (!active()) break
            succeeded += 1
            if (proposal !== undefined) {
              store.proposals[proposal.id] = proposal
              rt.inboxChanged?.()
              made += 1
            }
            const queue = store.agentsPending[folder]
            if (queue) {
              queue.records = withoutReviewedAgentsRecords(queue.records ?? [], reviewedOrders)
              if (queue.records.length === 0) delete store.agentsPending[folder]
            }
          } catch (error) {
            if (!active()) break
            failed += 1
            rt.warn('ds-bot: the AGENTS.md review of %s failed: %s', folder, error?.message ?? error)
          }
        }
      }
      const allFailed = !stopped && active() && succeeded === 0 && failed > 0
      if (!stopped && active() && !allFailed) {
        store.lastRun = Date.now()
        failedRunUntil = 0
      }
      pruneSettled(store)
      await persist()
      if (allFailed && !stopped) failedRunUntil = Date.now() + settings.retryMs
      return made
    })().finally(() => { running = undefined })
    return running
  }

  const due = () => {
    if (!enabled() || stopped || stuck !== undefined) return false
    if (Date.now() < failedRunUntil) return false
    const store = data()
    if (stuck !== undefined) return false
    const hasPending = Object.values(store.pending).some(sessions => sessions.length > 0)
      || (config.agentsMd !== false && Object.values(store.agentsPending).some(queue => queue.records?.length > 0))
    if (!hasPending || rt.readOnly() !== undefined) return false
    if (Object.keys(rt.workView()).length > 0 || Date.now() - lastActivity < settings.idleMs) return false
    return store.lastRun === undefined || Date.now() - store.lastRun >= settings.intervalMs
  }
  const learningChanged = () => {
    if (enabled()) {
      lastActivity = Date.now()
      return
    }
    generation += 1
    passController.abort()
    passController = new AbortController()
    started.clear()
    noted.clear()
  }
  ctx.effect(() => {
    const timer = setInterval(() => {
      if (due()) void run().catch(error => rt.warn('ds-bot: learning pass failed: %s', error?.message ?? error))
    }, settings.tickMs)
    timer.unref?.()
    return () => {
      stopped = true
      generation += 1
      passController.abort()
      clearInterval(timer)
      started.clear()
      noted.clear()
      // A new host may take over after disposal; finish only writes already queued.
      return writing
    }
  }, 'ds-bot: learning')
  ctx.on?.('agent/disposed', ({ agent }) => {
    const id = agent?.id
    if (id === undefined) return
    started.delete(id)
    if (rt.isIdleUnloading?.(id) !== true) noted.delete(id)
  })
  ctx.on?.('workspace/session-archived', ({ sessionId }) => {
    if (typeof sessionId !== 'string') return
    started.delete(sessionId)
    noted.delete(sessionId)
  })
  rt.onSessionReleased?.((id) => {
    started.delete(id)
    noted.delete(id)
  })

  // The user's answer to a card. Serialized per proposal id so double-clicks or
  // concurrent windows cannot run applySkill / applyAgents twice for the same proposal.
  const answering = new Set()
  async function answer({ id, approve }) {
    const store = data()
    if (stuck !== undefined) throw new Error('Learning state is unreadable; fix or move state.json before changing proposals.')
    if (answering.has(id)) throw Object.assign(new Error('This proposal is already being handled'), { code: 'bot/busy' })
    const proposal = Object.hasOwn(store.proposals, id) ? store.proposals[id] : undefined
    if (proposal === undefined) throw Object.assign(new Error('This proposal is no longer open'), { code: 'bot/stale' })
    answering.add(id)
    try {
      // The answered card stays where it was, read-only, with how it ended. A waiting
      // card shows in the Bot's current chat part, so that is where it stays.
      const settle = (outcome) => {
        delete store.proposals[id]
        const { saved: _saved, ...kept } = proposal
        const settled = { ...kept, sessionId: rt.chatOf(proposal.botId), outcome, settledAt: Date.now() }
        store.settled[id] = trimSettledEntry(settled, true)
        pruneSettled(store)
      }
      if (approve !== true) {
        settle('declined')
        const decline = proposal.kind === 'agents'
          ? { kind: 'agents', folder: proposal.folder, edits: proposal.edits.map(({ op, text, old }) => ({ op, text, old })), at: Date.now() }
          : { name: proposal.name, description: proposal.description, at: Date.now() }
        store.declined = [...store.declined, decline].slice(-settings.declinedMax)
        await persist()
        rt.inboxChanged?.()
        return { applied: false }
      }
      // A failed approval keeps the card, so the user can still decline it.
      if (proposal.kind === 'agents') await applyAgents(proposal)
      else await applySkill(proposal)
      settle('approved')
      await persist()
      rt.inboxChanged?.()
      return { applied: true }
    } finally {
      answering.delete(id)
    }
  }

  const agentsApplying = new Map()
  async function applyAgents(proposal) {
    const path = proposal.path
    const previous = agentsApplying.get(path) ?? Promise.resolve()
    let release
    const lock = new Promise(resolve => { release = resolve })
    const queued = previous.catch(() => {}).then(() => lock)
    agentsApplying.set(path, queued)
    await previous.catch(() => {})
    try {
      const folder = await rt.real(proposal.folder)
      await rt.workFolder(folder)
      if (join(folder, 'AGENTS.md') !== path) throw new Error('AGENTS.md changed since this was proposed')
      const readCurrent = async () => {
        try { return await readFile(path, 'utf8') } catch (error) {
          if (error?.code !== 'ENOENT') throw error
          return undefined
        }
      }
      const checkCurrent = current => {
        const existsNow = current !== undefined
        if (existsNow !== proposal.exists || hashOf(current ?? '') !== proposal.base) {
          throw new Error('AGENTS.md changed since this was proposed')
        }
      }
      checkCurrent(await readCurrent())
      const temp = `${path}.${process.pid}.${randomUUID()}.tmp`
      try {
        await writeFileFlushed(temp, proposal.content, 'utf8')
        checkCurrent(await readCurrent())
        await replaceFile(temp, path)
      } finally {
        await unlink(temp).catch(() => {})
      }
    } finally {
      release()
      if (agentsApplying.get(path) === queued) agentsApplying.delete(path)
    }
  }

  async function applySkill(proposal) {
    const bot = rt.botOf(proposal.botId)
    if (bot === undefined) throw new Error('The Bot that learned this skill is gone')
    const current = skillsOf()[proposal.name]
    const store = data()
    if (proposal.action === 'create') {
      if (proposal.saved) {
        if (current === undefined || current.description !== proposal.description || current.content !== proposal.content) {
          throw new Error(`${proposal.name} changed since this was proposed`)
        }
        store.learned[bot.id] = [...new Set([...(store.learned[bot.id] ?? []), current.name])]
        await persist()
      } else {
        if (current !== undefined) throw new Error(`A skill named ${proposal.name} exists now`)
        const item = await rt.capabilitySave({ name: proposal.name, kind: 'skill', description: proposal.description, content: proposal.content }, { botId: bot.id, ui: false })
        proposal.saved = true
        store.learned[bot.id] = [...new Set([...(store.learned[bot.id] ?? []), item.name])]
        await persist()
      }
    } else if (proposal.action === 'update') {
      if (current === undefined || hashOf(`${current.description}\n${current.content}`) !== proposal.base) throw new Error(`${proposal.name} changed since this was proposed`)
      const item = await rt.capabilitySave({ name: proposal.name, kind: 'skill', description: proposal.description, content: proposal.content }, { botId: bot.id, ui: false })
      store.learned[bot.id] = [...new Set([...(store.learned[bot.id] ?? []), item.name])]
      await persist()
    }
    if (!(bot.capabilities ?? []).includes(proposal.name)) await rt.capabilityEndpoint('bot-capability', { botId: bot.id, name: proposal.name, attached: true })
  }

  async function learningEndpoint(endpoint, body) {
    if (endpoint === 'learning-answer') return answer({ id: String(body.id ?? ''), approve: body.approve === true })
    throw new Error(`Unknown endpoint ${endpoint}`)
  }

  async function removeLearned(name) {
    const learned = data().learned
    const deleted = String(name ?? '')
    for (const [botId, names] of Object.entries(learned)) {
      learned[botId] = (Array.isArray(names) ? names : []).filter(entry => entry !== deleted)
    }
    await persist()
  }

  async function dropBot(botId) {
    const bot = rt.botOf(botId)
    const sessions = new Set([
      botId,
      rt.chatOf?.(botId),
      ...(bot?.segments ?? []).map(segment => segment?.sessionId),
      ...(bot?.tasks ?? []).flatMap(task => [task?.sessionId, ...(task?.segments ?? []).map(segment => segment?.sessionId)]),
    ].filter(Boolean))
    for (const sessionId of sessions) {
      started.delete(sessionId)
      noted.delete(sessionId)
    }
    if (stuck !== undefined) return
    const store = data()
    if (stuck !== undefined) return
    let changed = false
    if (Object.hasOwn(store.pending, botId)) {
      for (const sessionId of store.pending[botId] ?? []) sessions.add(sessionId)
      delete store.pending[botId]
      changed = true
    }
    if (Object.hasOwn(store.learned, botId)) {
      delete store.learned[botId]
      changed = true
    }
    for (const sessionId of sessions) {
      if (Object.hasOwn(store.cursors, sessionId)) {
        delete store.cursors[sessionId]
        changed = true
      }
    }
    for (const [id, entry] of Object.entries(store.proposals)) {
      if (entry?.botId === botId) {
        delete store.proposals[id]
        changed = true
      }
    }
    for (const [id, entry] of Object.entries(store.settled)) {
      if (entry?.botId === botId) {
        delete store.settled[id]
        changed = true
      }
    }
    if (changed) {
      await persist()
      rt.inboxChanged?.()
    }
  }
  rt.onBotDelete?.(dropBot)

  // Per Bot, its proposals waiting for the user.
  const learningView = () => {
    const byBot = {}
    for (const entry of Object.values(data().proposals)) {
      if (rt.botOf(entry.botId) !== undefined) (byBot[entry.botId] ??= []).push(entry)
    }
    return byBot
  }
  // Per Bot, the answered proposals of its current chat part.
  const learningSettledView = () => {
    const byBot = {}
    for (const entry of Object.values(data().settled)) {
      if (rt.botOf(entry.botId) !== undefined && entry.sessionId === rt.chatOf(entry.botId)) (byBot[entry.botId] ??= []).push(entry)
    }
    return byBot
  }

  const capabilityDelete = rt.capabilityDelete
  rt.capabilityDelete = async (...args) => {
    const result = await capabilityDelete(...args)
    await removeLearned(args[0])
    return result
  }
  const capabilityEndpoint = rt.capabilityEndpoint
  rt.capabilityEndpoint = async (endpoint, body, ...args) => {
    const result = await capabilityEndpoint(endpoint, body, ...args)
    if (endpoint === 'capability-delete') await removeLearned(body?.name)
    return result
  }

  Object.assign(rt, { learningView, learningSettledView, learningEnabled: enabled, learningAvailable: () => available, learningChanged, learningEndpoint, learningRun: run, learningDue: due })
}
