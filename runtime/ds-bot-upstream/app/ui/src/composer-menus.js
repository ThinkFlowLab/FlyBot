import { createElement as h, Fragment, useEffect, useRef } from 'react'
import { chatRows, mentionRows, sessionMention } from '../../../ds-bot/src/client/at-menu.js'
import { NEW_PART, commandEntries } from '../../../ds-bot/src/client/command-actions.js'
import { canSetGoal } from '../../../ds-bot/src/client/goal-model.js'
import { t } from '../../../ds-bot/src/client/i18n.js'
import {
  BlocksIcon, ChatsIcon, ClockIcon, DownloadIcon, FileIcon, FolderIcon, GoalIcon,
  InfoIcon, LayersIcon, PaperclipIcon, PeopleIcon, SendIcon, ShieldIcon, SideIcon, SlidersIcon, TerminalIcon,
} from '../../../ds-bot/src/client/icons.js'
import { BotMark } from '../../../ds-bot/src/client/mark.js'
import { relativeShort } from '../../../ds-bot/src/client/text.js'
import { ALL_WORDS } from '../../../ds-bot/src/shared/mentions.js'

import {
  BUILTIN_COMMAND_ALIASES,
  activeComposerTrigger,
  aliasesOfCommand,
  applyTriggerText,
  formatClassicFileMention,
  resolveClassicCommand,
} from './composer-triggers.js'
export {
  BUILTIN_COMMAND_ALIASES,
  activeComposerTrigger,
  aliasesOfCommand,
  applyTriggerText,
  formatClassicFileMention,
  resolveClassicCommand,
}

const PlanModeIcon = () => h('svg', { width: 14, height: 14, viewBox: '0 0 20 20', fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
  h('rect', { x: 4, y: 3.5, width: 12, height: 13, rx: 2 }),
  h('path', { d: 'M7 7.5h6M7 10.5h6M7 13.5h3.5' }))

const CLASSIC_COMMAND_FACES = {
  compact: { label: 'Compact conversation', description: 'Summarize earlier messages to free context', icon: LayersIcon },
  permission: { label: 'Switch permission preset', description: 'Change permission level for this session', icon: ShieldIcon },
  goal: { label: 'Set a goal', description: '', icon: GoalIcon },
  export: { label: 'Export conversation', description: '', icon: DownloadIcon },
  feedback: { label: 'Send feedback', description: '', icon: SendIcon },
}

function cleanSubtitle(raw, ...duplicates) {
  const value = typeof raw === 'string' ? raw.trim() : ''
  if (value === '') return ''
  const lower = value.toLowerCase()
  for (const other of duplicates) {
    if (typeof other === 'string' && other.trim().toLowerCase() === lower) return ''
  }
  return value
}

const SLASH_FILES_LIMIT_EMPTY = 10
const SLASH_FILES_LIMIT_QUERY = 24

function fileTitleAndDir(rawPath) {
  const clean = String(rawPath ?? '').replace(/\/+$/, '')
  const slash = clean.lastIndexOf('/')
  if (slash < 0) return { title: clean, dir: '' }
  return { title: clean.slice(slash + 1), dir: clean.slice(0, slash) }
}

function matchesQuery(needle, ...fields) {
  if (needle === '') return true
  return fields.some(field => typeof field === 'string' && field.toLowerCase().includes(needle))
}

/**
 * Builds the available `/` slash command items for the current Bot, group, or Classic Agent chat.
 * For Classic Agent chats, merges DSH host commands, user-invocable skills, and workspace files
 * when `classicCatalog` is provided alongside the built-in `/files`, `/terminal`, and `/shortcuts`.
 */
export function buildSlashCommands({
  roster,
  sessionId,
  actions,
  query = '',
  classicCatalog = null,
  onRunCommand = null,
  onOpenModel = null,
  onAttachFile = null,
  onOpenPermission = null,
  onOpenFeedback = null,
}) {
  if (!roster?.ready || !sessionId) return []
  const room = roster.roomsById?.[sessionId]
  const bot = roster.byId?.[sessionId]
  const isAgent = !room && !bot && roster.agentOf?.[sessionId] !== undefined
  if (!room && !bot && !isAgent) return []

  const needle = query.trim().toLowerCase()

  if (isAgent) {
    const items = []
    const seenCmds = new Set()
    const hostCommands = Array.isArray(classicCatalog?.commands) ? classicCatalog.commands : []
    const skills = Array.isArray(classicCatalog?.skills) ? classicCatalog.skills : []
    const files = Array.isArray(classicCatalog?.files) ? classicCatalog.files : []
    const hasRichCatalog = hostCommands.length > 0 || skills.length > 0 || files.length > 0

    const planActive = classicCatalog?.planActive === true
    for (const cmd of hostCommands) {
      if (!cmd?.name || seenCmds.has(cmd.name)) continue
      seenCmds.add(cmd.name)
      const aliases = aliasesOfCommand(cmd)
      const aliasTokens = aliases.flatMap(alias => [alias, `/${alias}`])
      if (cmd.name === 'plan') {
        const code = planActive ? '/plan off' : '/plan'
        const label = planActive ? t('Exit plan mode') : t('Enter plan mode')
        const description = cleanSubtitle(
          planActive ? t('Leave plan mode') : t('Plan before making changes'),
          label,
          code,
        )
        if (!matchesQuery(needle, '/plan', code, 'plan', ...aliasTokens, label, description)) continue
        items.push({
          key: 'host-cmd:plan',
          kind: 'command',
          name: code,
          aliases,
          label,
          description,
          icon: PlanModeIcon,
          ...(hasRichCatalog ? { section: t('Commands') } : {}),
          run: () => onRunCommand?.(code),
        })
        continue
      }
      const face = CLASSIC_COMMAND_FACES[cmd.name]
      const code = `/${cmd.name}`
      const label = face ? t(face.label) : code
      const rawDescription = face ? (face.description ? t(face.description) : '') : (cmd.description || '')
      const description = cleanSubtitle(rawDescription, label, code)
      const icon = face?.icon ?? TerminalIcon
      if (!matchesQuery(needle, code, cmd.name, ...aliasTokens, label, description)) continue
      if (cmd.name === 'permission' && typeof onOpenPermission === 'function') {
        items.push({
          key: 'host-cmd:permission',
          kind: 'command',
          name: code,
          aliases,
          label,
          description,
          icon,
          ...(hasRichCatalog ? { section: t('Commands') } : {}),
          run: () => onOpenPermission(),
        })
        continue
      }
      if (cmd.name === 'feedback' && typeof onOpenFeedback === 'function') {
        items.push({
          key: 'host-cmd:feedback',
          kind: 'command',
          name: code,
          aliases,
          label,
          description,
          icon,
          ...(hasRichCatalog ? { section: t('Commands') } : {}),
          run: () => onOpenFeedback(),
        })
        continue
      }
      // Commands with an input hint insert `/<name> ` so the user can supply arguments.
      const insertOnly = cmd.input !== undefined
      items.push({
        key: `host-cmd:${cmd.name}`,
        kind: insertOnly ? 'insert' : 'command',
        name: code,
        aliases,
        label,
        description,
        icon,
        ...(hasRichCatalog ? { section: t('Commands') } : {}),
        ...(insertOnly
          ? { insertText: `${code} ` }
          : { run: () => onRunCommand?.(code) }),
      })
    }

    if (typeof onOpenModel === 'function' && !seenCmds.has('model')) {
      const label = t('Switch model')
      const description = t('Choose model and thinking level')
      if (matchesQuery(needle, '/model', 'model', '/模型', '模型', label, description)) {
        items.push({
          key: 'cmd:model',
          kind: 'command',
          name: '/model',
          aliases: ['模型'],
          label,
          description,
          icon: SlidersIcon,
          ...(hasRichCatalog ? { section: t('Commands') } : {}),
          run: () => onOpenModel(),
        })
      }
    }
    if (typeof onAttachFile === 'function' && !seenCmds.has('file')) {
      const label = t('Add files')
      const description = t('Attach files to this message')
      if (matchesQuery(needle, '/file', 'file', '/文件', '文件', label, description)) {
        items.push({
          key: 'cmd:file',
          kind: 'command',
          name: '/file',
          aliases: ['文件'],
          label,
          description,
          icon: PaperclipIcon,
          ...(hasRichCatalog ? { section: t('Commands') } : {}),
          run: () => onAttachFile(),
        })
      }
    }
    if (typeof actions?.openFiles === 'function' && !seenCmds.has('files')) {
      const label = t('Files')
      const description = t('Browse workspace files')
      if (matchesQuery(needle, '/files', label, description)) {
        items.push({
          key: 'cmd:files',
          kind: 'command',
          name: '/files',
          label,
          description,
          icon: FolderIcon,
          ...(hasRichCatalog ? { section: t('Commands') } : {}),
          run: () => actions.openFiles(),
        })
      }
    }
    if (actions?.canOpenTerminal?.() === true && typeof actions?.newTerminal === 'function' && !seenCmds.has('terminal')) {
      const label = t('Terminal')
      const description = t('Open a workspace terminal')
      if (matchesQuery(needle, '/terminal', label, description)) {
        items.push({
          key: 'cmd:terminal',
          kind: 'command',
          name: '/terminal',
          label,
          description,
          icon: TerminalIcon,
          ...(hasRichCatalog ? { section: t('Commands') } : {}),
          run: () => actions.newTerminal(),
        })
      }
    }
    if (typeof actions?.openShortcuts === 'function' && !seenCmds.has('shortcuts')) {
      const label = t('Keyboard shortcuts')
      const description = t('View keyboard shortcuts')
      if (matchesQuery(needle, '/shortcuts', label, description)) {
        items.push({
          key: 'cmd:shortcuts',
          kind: 'command',
          name: '/shortcuts',
          label,
          description,
          icon: InfoIcon,
          ...(hasRichCatalog ? { section: t('Commands') } : {}),
          run: () => actions.openShortcuts(),
        })
      }
    }

    for (const skill of skills) {
      if (!skill?.name) continue
      const code = `/${skill.name}`
      const desc = cleanSubtitle(skill.description || skill.whenToUse || '', skill.name, code)
      if (!matchesQuery(needle, code, skill.name, desc)) continue
      items.push({
        key: `skill:${skill.name}`,
        kind: 'insert',
        name: code,
        label: skill.name,
        description: desc,
        icon: BlocksIcon,
        section: t('Skills'),
        insertText: `${code} `,
      })
    }

    const fileLimit = needle === '' ? SLASH_FILES_LIMIT_EMPTY : SLASH_FILES_LIMIT_QUERY
    let fileCount = 0
    for (const entry of files) {
      if (fileCount >= fileLimit) break
      if (!entry?.path) continue
      if (!matchesQuery(needle, entry.path)) continue
      const formatted = formatClassicFileMention(entry, false)
      if (!formatted) continue
      const { title, dir } = fileTitleAndDir(entry.path)
      const label = entry.kind === 'directory' ? `${title}/` : title
      items.push({
        key: `file:${entry.kind}:${entry.path}`,
        kind: 'insert',
        name: entry.kind === 'directory' ? `${entry.path}/` : entry.path,
        label,
        description: cleanSubtitle(dir, label, title),
        icon: entry.kind === 'directory' ? FolderIcon : FileIcon,
        section: t('Files'),
        insertText: entry.kind === 'directory' ? formatted : `${formatted} `,
      })
      fileCount += 1
    }

    return items
  }

  const items = []
  const snapshot = { getSnapshot: () => roster }
  const { contributions, decorations } = commandEntries({ roster: snapshot, actions })
  const session = { sessionId }
  const sessionSkills = Array.isArray(classicCatalog?.skills) ? classicCatalog.skills : []
  const hasRichCatalog = sessionSkills.length > 0

  for (const contrib of contributions) {
    if (typeof contrib.available === 'function' && !contrib.available(session)) continue
    const description = contrib.name === NEW_PART && room
      ? t('Start a clean part for idle Bots here, or add @Bot')
      : (typeof contrib.description === 'function' ? contrib.description() : '')
    items.push({
      key: `cmd:${contrib.name}`,
      name: `/${contrib.name}`,
      ...(Array.isArray(contrib.aliases) && contrib.aliases.length > 0 ? { aliases: contrib.aliases } : {}),
      label: typeof contrib.label === 'function' ? contrib.label() : contrib.name,
      description,
      icon: contrib.icon ?? ClockIcon,
      ...(hasRichCatalog ? { section: t('Commands') } : {}),
      run: () => contrib.ui?.run?.(session),
    })
  }

  if (bot && !room && (typeof actions?.newSideChat === 'function' || typeof actions?.openSideChat === 'function')) {
    items.push({
      key: 'cmd:side',
      kind: 'insert',
      name: '/side',
      label: t('Side chat'),
      description: t('Ask without interrupting'),
      icon: SideIcon,
      ...(hasRichCatalog ? { section: t('Commands') } : {}),
      insertText: '/side ',
    })
  }

  const goalDec = decorations.find(item => item.name === 'goal')
  if (goalDec && canSetGoal(room, roster) && (!goalDec.available || goalDec.available(session))) {
    items.push({
      key: 'cmd:goal',
      name: '/goal',
      label: t('Set a goal'),
      description: t('Set a goal for this group chat'),
      icon: GoalIcon,
      ...(hasRichCatalog ? { section: t('Commands') } : {}),
      run: () => goalDec.ui?.run?.(session),
    })
  }

  if (typeof actions?.showDetails === 'function') {
    items.push({
      key: 'cmd:details',
      name: '/details',
      label: t('Details'),
      description: t('View conversation details'),
      icon: SlidersIcon,
      ...(hasRichCatalog ? { section: t('Commands') } : {}),
      run: () => actions.showDetails(sessionId),
    })
  }

  if (typeof actions?.openShortcuts === 'function') {
    items.push({
      key: 'cmd:shortcuts',
      name: '/shortcuts',
      label: t('Keyboard shortcuts'),
      description: t('View keyboard shortcuts'),
      icon: InfoIcon,
      ...(hasRichCatalog ? { section: t('Commands') } : {}),
      run: () => actions.openShortcuts(),
    })
  }

  for (const skill of sessionSkills) {
    if (!skill?.name) continue
    const code = `/${skill.name}`
    const desc = cleanSubtitle(skill.description || skill.whenToUse || '', skill.name, code)
    items.push({
      key: `skill:${skill.name}`,
      kind: 'insert',
      name: code,
      label: skill.name,
      description: desc,
      icon: BlocksIcon,
      section: t('Skills'),
      insertText: `${code} `,
    })
  }

  if (needle === '') return items
  return items.filter(item => item.name.toLowerCase().includes(needle)
    || item.label.toLowerCase().includes(needle)
    || item.description.toLowerCase().includes(needle)
    || (Array.isArray(item.aliases) && item.aliases.some(alias => alias.toLowerCase().includes(needle))))
}

/**
 * Computes the list of selectable items for a composer trigger menu (`mention`, `reference`, or `command`).
 */
export function buildComposerMenuItems({
  mode,
  query = '',
  quoted = false,
  roster,
  sessions,
  sessionId,
  actions,
  classicCatalog = null,
  onRunCommand = null,
  onOpenModel = null,
  onAttachFile = null,
  onOpenPermission = null,
  onOpenFeedback = null,
}) {
  if (!roster?.ready || !sessionId) return []
  const isAgent = !roster.byId?.[sessionId] && !roster.roomsById?.[sessionId] && roster.agentOf?.[sessionId] !== undefined

  if (mode === 'mention') {
    const files = Array.isArray(classicCatalog?.files) ? classicCatalog.files : []
    const fileItems = []
    for (const entry of files.slice(0, 32)) {
      if (!entry?.path) continue
      const formatted = formatClassicFileMention(entry, quoted)
      if (!formatted) continue
      const isDir = entry.kind === 'directory'
      const { title, dir } = fileTitleAndDir(entry.path)
      const label = isDir ? `${title}/` : title
      fileItems.push({
        key: `atfile:${entry.kind}:${entry.path}`,
        kind: 'insert',
        isDirectory: isDir,
        icon: isDir ? FolderIcon : FileIcon,
        title: label,
        subtitle: cleanSubtitle(dir, label, title),
        section: t('Workspace files'),
        insertText: isDir ? formatted : `${formatted} `,
        ...(isDir ? {
          drillText: formatted,
          enterInsertText: formatClassicFileMention(entry, quoted, { closeDirectory: true }),
        } : {}),
      })
    }
    if (isAgent) return fileItems
    const rows = mentionRows(roster, sessionId, query) ?? []
    const memberItems = rows.map((row) => {
      // Only emit localized "@Everyone" when `mentionSpans` recognizes the word (e.g. "Everyone", "所有人");
      // otherwise emit "@everyone " so group routing reaches every member across all locales.
      const rawWord = String(row.text ?? '').replace(/^@/, '').trim().toLowerCase()
      const everyoneText = ALL_WORDS.includes(rawWord) ? row.text : '@everyone '
      return {
        key: row.bot ? `bot:${row.bot.id}` : 'room:everyone',
        kind: 'insert',
        bot: row.bot,
        icon: row.bot ? null : PeopleIcon,
        title: row.bot ? row.bot.name : t('Everyone'),
        subtitle: row.bot?.role || (row.room ? t('{count} members', { count: row.room.members.length }) : ''),
        ...(fileItems.length > 0 ? { section: t('Members') } : {}),
        insertText: row.bot ? row.text : everyoneText,
      }
    })
    return [...memberItems, ...fileItems]
  }
  if (mode === 'reference') {
    const rows = chatRows(roster, sessions, sessionId)
    const needle = query.trim().toLowerCase()
    const filtered = needle === ''
      ? rows
      : rows.filter(row => (row.bot?.name ?? row.label).toLowerCase().includes(needle))
    return filtered.map((row) => ({
      key: `ref:${row.sessionId}`,
      kind: 'insert',
      bot: row.bot,
      icon: row.bot ? null : ChatsIcon,
      title: row.bot ? row.bot.name : row.label,
      subtitle: row.updatedAt ? relativeShort(row.updatedAt) : '',
      insertText: `${sessionMention(row.sessionId, row.label)} `,
    }))
  }
  if (mode === 'command') {
    return buildSlashCommands({
      roster,
      sessionId,
      actions,
      query,
      classicCatalog,
      onRunCommand,
      onOpenModel,
      onAttachFile,
      onOpenPermission,
      onOpenFeedback,
    }).map(cmd => ({
      key: cmd.key,
      kind: cmd.kind === 'insert' ? 'insert' : 'command',
      icon: cmd.icon,
      title: cmd.label,
      code: cmd.section === t('Files') ? undefined : cmd.name,
      subtitle: cmd.description,
      ...(cmd.section ? { section: cmd.section } : {}),
      ...(cmd.insertText !== undefined ? { insertText: cmd.insertText } : {}),
      ...(cmd.run ? { run: cmd.run } : {}),
    }))
  }
  return []
}

const keepFocus = event => event.preventDefault()

/**
 * Floating listbox above the composer for `@` mentions/files, `+ → Reference a chat`, and `/` commands/skills/files.
 */
export function ComposerMenu({ items, activeIndex, label, breadcrumb = '', onHover, onSelect }) {
  const listRef = useRef(null)
  useEffect(() => {
    listRef.current?.querySelector?.('[aria-selected="true"]')?.scrollIntoView?.({ block: 'nearest' })
  }, [activeIndex, items.length])
  if (!Array.isArray(items) || items.length === 0) return null
  const clamped = Math.max(0, Math.min(activeIndex, items.length - 1))
  let lastSection
  return h('div', {
    ref: listRef,
    className: 'dsb-cmenu',
    role: 'listbox',
    'aria-label': label,
    onMouseDown: keepFocus,
  },
  breadcrumb ? h('div', { className: 'dsb-cmenu-crumb', role: 'presentation' },
    h(FolderIcon),
    h('span', { className: 'dsb-cmenu-crumb-path' }, breadcrumb)) : null,
  items.map((item, index) => {
    const selected = index === clamped
    const showHeading = item.section && item.section !== lastSection
    if (item.section) lastSection = item.section
    return h(Fragment, { key: item.key },
      showHeading ? h('div', { className: 'dsb-cmenu-sec', role: 'presentation' }, item.section) : null,
      h('button', {
        type: 'button',
        role: 'option',
        className: 'dsb-cmenu-row',
        'aria-selected': selected,
        onMouseMove: () => { if (index !== clamped) onHover?.(index) },
        onClick: () => onSelect?.(item),
      },
      h('span', { className: 'dsb-cmenu-lead', 'aria-hidden': true },
        item.bot ? h(BotMark, { bot: item.bot, size: 18 })
          : item.icon ? h(item.icon) : null),
      h('span', { className: 'dsb-cmenu-text' },
        h('span', { className: 'dsb-cmenu-title' },
          item.title,
          item.code ? h('span', { className: 'dsb-cmenu-code' }, item.code) : null),
        item.subtitle ? h('span', { className: 'dsb-cmenu-sub' }, item.subtitle) : null)))
  }))
}

const syncMenusModule = Object.freeze({ buildComposerMenuItems, buildSlashCommands, ComposerMenu })

export function useComposerMenusModule() {
  return syncMenusModule
}

export function loadComposerMenus() {
  return Promise.resolve(syncMenusModule)
}
