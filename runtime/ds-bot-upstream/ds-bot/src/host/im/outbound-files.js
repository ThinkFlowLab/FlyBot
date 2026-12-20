// Resolves a local file a Bot linked in Markdown through the same workspace,
// approved-folder, private-Bot and data-root fences used for outbound images.
import { stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, extname, isAbsolute, resolve } from 'node:path'
import { within } from '../folders.js'
import { cleanLocalTarget } from '../local-targets.js'
import { approvedRealDirectory, readFileWithinRoot, rootedAccessPath } from '../safe-file.js'
import { FILE_EXTENSIONS } from './outbound-images.js'

const FILE_MAX = 5 * 1024 * 1024
const MIME_BY_EXT = new Map([
  ['.pdf', 'application/pdf'],
  ['.doc', 'application/msword'],
  ['.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
  ['.xls', 'application/vnd.ms-excel'],
  ['.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
  ['.ppt', 'application/vnd.ms-powerpoint'],
  ['.pptx', 'application/vnd.openxmlformats-officedocument.presentationml.presentation'],
  ['.csv', 'text/csv'],
  ['.zip', 'application/zip'],
  ['.rar', 'application/vnd.rar'],
  ['.7z', 'application/x-7z-compressed'],
  ['.tar', 'application/x-tar'],
  ['.gz', 'application/gzip'],
  ['.tgz', 'application/gzip'],
  ['.epub', 'application/epub+zip'],
  ['.tex', 'application/x-tex'],
  ['.rtf', 'application/rtf'],
  ['.odt', 'application/vnd.oasis.opendocument.text'],
  ['.ods', 'application/vnd.oasis.opendocument.spreadsheet'],
  ['.odp', 'application/vnd.oasis.opendocument.presentation'],
  ['.txt', 'text/plain'],
  ['.md', 'text/markdown'],
  ['.html', 'text/html'],
  ['.htm', 'text/html'],
  ['.mp3', 'audio/mpeg'],
  ['.wav', 'audio/wav'],
  ['.ogg', 'audio/ogg'],
  ['.flac', 'audio/flac'],
  ['.mp4', 'video/mp4'],
  ['.mov', 'video/quicktime'],
  ['.webm', 'video/webm'],
])

const cleanLocalPath = raw => cleanLocalTarget(raw, {
  empty: 'No file named',
  unsupported: 'Unsupported file scheme',
  invalidFileUrl: 'Invalid file URL',
})

const realOf = async (rt, path) => (rt.realBeyond?.(path) ?? rt.real(path))

const validFolder = dir => (typeof dir === 'string' && dir.trim() !== '' && isAbsolute(dir) ? dir : undefined)

// A Session's working folder without waking or resuming the Agent: live memory
// first, then cold on-disk state, so archived segments keep resolving to the
// folder they actually ran in. `resolveAgent` resumes dormant Agents and
// refuses archived segments outright, so it is only the compatibility fallback
// for minimal test stubs that omit `readSessionFolder`; when `readSessionFolder`
// exists its answer (including `undefined`, invalid values, or errors) is final
// and never falls back.
const readFolderForSession = async (rt, sessionId) => {
  if (typeof rt.readSessionFolder === 'function') {
    try { return validFolder(await rt.readSessionFolder(sessionId)) } catch { return undefined }
  }
  if (typeof rt.resolveAgent !== 'function') return undefined
  try {
    const agent = await rt.resolveAgent(sessionId)
    return validFolder(rt.sessionFolder?.(agent?.session))
  } catch {
    return undefined
  }
}

const readBoundedFile = async (root, path, maxBytes) => {
  try {
    return await readFileWithinRoot(root, path, maxBytes)
  } catch (error) {
    if (error?.safeFileReason === 'too-large') throw new Error(`File over the IM platform's ${maxBytes}-byte limit`)
    throw error
  }
}

export async function resolveOutboundFile(rt, { sessionId, path, trustedAuthorId, maxBytes = FILE_MAX }) {
  const cleanPath = cleanLocalPath(path)
  const groupOwner = rt.groupOwners?.get(sessionId)
  const pastOwner = rt.pastOwners?.get(sessionId)
  const room = rt.roomOf?.(sessionId) ?? rt.roomOf?.(groupOwner?.roomId ?? pastOwner?.roomId)
  const botId = groupOwner?.botId ?? (pastOwner?.roomId !== undefined ? pastOwner.botId : undefined)
    ?? (room === undefined ? rt.chatOwners?.get(sessionId) ?? pastOwner?.botId ?? rt.botOf?.(sessionId)?.id : undefined)
  if (botId === undefined && room === undefined && rt.agentOf?.(sessionId) === undefined) throw new Error('Unknown session')
  const authorId = room !== undefined && typeof trustedAuthorId === 'string' && rt.botOf?.(trustedAuthorId) !== undefined
    && (room.members?.includes(trustedAuthorId) || rt.botOf?.(trustedAuthorId)?.private !== true)
    ? trustedAuthorId
    : undefined
  const targetSessionId = room !== undefined
    ? (sessionId === room.id && rt.sessionOfRoom?.(room) !== sessionId && !(room.parts ?? []).some(part => part.sessionId === sessionId)
      ? rt.sessionOfRoom?.(room) ?? sessionId
      : sessionId)
    : (sessionId === botId && pastOwner === undefined && !rt.chatOwners?.has(sessionId)
      ? rt.chatOf?.(botId) ?? sessionId
      : sessionId)
  const baseDir = await readFolderForSession(rt, targetSessionId)
    ?? rt.workDirOf?.({ botId, roomId: room?.id }) ?? rt.teamFolder?.() ?? rt.defaultTeamFolder?.()
  if (!baseDir) throw new Error('Workspace unavailable')
  const realBase = await realOf(rt, baseDir)
  const baseOpenPath = await rootedAccessPath(cleanPath, baseDir, realBase)
  let openPath = baseOpenPath
  let authorizedRoot = realBase
  let realPath = await realOf(rt, baseOpenPath ?? resolve(realBase, cleanPath))
  let allowed = baseOpenPath !== undefined && within(baseOpenPath, realBase) && within(realPath, realBase)

  if (!isAbsolute(cleanPath) && authorId !== undefined) {
    const authorDir = rt.workDirOf?.({ botId: authorId, roomId: room?.id })
    if (authorDir) {
      const realAuthorBase = await realOf(rt, authorDir)
      if (realAuthorBase !== realBase) {
        const authorOpenPath = await rootedAccessPath(cleanPath, authorDir, realAuthorBase)
        const authorPath = await realOf(rt, authorOpenPath ?? resolve(realAuthorBase, cleanPath))
        if (authorOpenPath !== undefined && within(authorOpenPath, realAuthorBase) && within(authorPath, realAuthorBase)
          && await stat(authorPath).then(info => info.isFile(), () => false)) {
          realPath = authorPath
          openPath = authorOpenPath
          authorizedRoot = realAuthorBase
          allowed = true
        }
      }
    }
  }

  if (!allowed && isAbsolute(cleanPath)) {
    const roomId = room?.id
    const workDirs = [
      rt.teamFolder?.(), rt.defaultTeamFolder?.(), rt.workDirOf?.({ botId, roomId }),
      ...(authorId === undefined ? [] : [rt.workDirOf?.({ botId: authorId, roomId }), rt.workDirOf?.({ botId: authorId })]),
    ].filter(Boolean)
    for (const dir of new Set(workDirs)) {
      const realDir = await rt.real(dir)
      const candidate = await rootedAccessPath(cleanPath, dir, realDir)
      if (candidate !== undefined && within(candidate, realDir) && within(realPath, realDir)) {
        openPath = candidate
        authorizedRoot = realDir
        allowed = true
        break
      }
    }
    if (!allowed) {
      const containsFile = async (dirs) => {
        for (const dir of dirs ?? []) {
          const approved = await approvedRealDirectory(dir)
          const candidate = approved === undefined ? undefined : await rootedAccessPath(cleanPath, dir, approved)
          if (candidate !== undefined && within(candidate, approved) && within(realPath, approved)) {
            openPath = candidate
            authorizedRoot = approved
            return true
          }
        }
        return false
      }
      const extraRoomId = roomId ?? groupOwner?.roomId ?? pastOwner?.roomId ?? rt.taskOwners?.get(sessionId)?.roomId
      allowed = await containsFile(rt.extraDirsOf?.({ botId: extraRoomId === undefined ? botId : undefined, roomId: extraRoomId }))
      const extraAuthorId = authorId ?? botId
      if (!allowed && extraRoomId !== undefined && typeof extraAuthorId === 'string') {
        allowed = await containsFile(rt.extraDirsOf?.({ botId: extraAuthorId, roomId: extraRoomId }))
      }
    }
    if (!allowed && rt.engineOfBot?.(rt.botOf?.(authorId ?? botId)) === 'local-antigravity') {
      const rawUserHome = resolve(homedir())
      const realUserHome = await rt.real(homedir())
      for (const dir of ['antigravity-cli', 'antigravity']) {
        const artifactRoot = resolve(rawUserHome, '.gemini', dir, 'brain')
        const realArtifactRoot = resolve(realUserHome, '.gemini', dir, 'brain')
        const candidate = await rootedAccessPath(cleanPath, artifactRoot, realArtifactRoot)
        if (candidate !== undefined && within(candidate, realArtifactRoot) && within(realPath, realArtifactRoot)) {
          openPath = candidate
          authorizedRoot = realArtifactRoot
          allowed = true
          break
        }
      }
    }
    if (!allowed) {
      const partIds = new Set([
        ...(rt.partsOf?.(botId, room?.id) ?? []).map(part => part.sessionId),
        ...(authorId === undefined ? [] : [
          ...(rt.partsOf?.(authorId, room?.id) ?? []).map(part => part.sessionId),
          ...(rt.partsOf?.(authorId) ?? []).map(part => part.sessionId),
        ]),
      ])
      for (const partSessionId of partIds) {
        const partDir = await readFolderForSession(rt, partSessionId)
        if (partDir) {
          const realPartDir = await rt.real(partDir)
          const candidate = await rootedAccessPath(cleanPath, partDir, realPartDir)
          if (candidate !== undefined && within(candidate, realPartDir) && within(realPath, realPartDir)) {
            openPath = candidate
            authorizedRoot = realPartDir
            allowed = true
            break
          }
        }
      }
    }
  }

  // Same private-Bot fence as mobile.js markdown images: a shared workspace can
  // still hold a nested folder of a private Bot, and its files must not reach
  // other readers. In a group chat the file is read on behalf of every reader,
  // not of its author, so no Bot is `self` there. A symlink or a case-only
  // spelling can make the opened chain diverge from the real target, so both
  // spellings are checked.
  const isGroup = room !== undefined
    || groupOwner?.roomId !== undefined
    || pastOwner?.roomId !== undefined
    || rt.taskOwners?.get(sessionId)?.roomId !== undefined
  const self = isGroup ? undefined : authorId ?? botId
  const privateOwnerOf = typeof rt.privateOwnerOf === 'function'
    ? async (target, base) => rt.privateOwnerOf(target, { self, base })
    : async () => undefined
  const privateOwner = (await privateOwnerOf(realPath, realBase))
    ?? (openPath !== undefined && openPath !== realPath ? await privateOwnerOf(openPath, realBase) : undefined)
  const home = await realOf(rt, homedir()).catch(() => resolve(homedir()))
  const team = rt.teamFolder?.()
  const realTeam = team === undefined ? undefined : await realOf(rt, team)
  const hitsSensitive = async (dir) => {
    const realDir = await realOf(rt, dir)
    const workspaceException = realTeam !== undefined && within(realPath, realTeam) && !within(realDir, realTeam) && within(realTeam, realDir)
    return [resolve(dir), realDir].some(candidate => within(realPath, candidate) && !workspaceException)
  }
  let sensitive = false
  for (const dir of [resolve(home, '.dsh'), resolve(home, '.ds-bot')]) {
    if (await hitsSensitive(dir)) { sensitive = true; break }
  }
  if (!allowed || authorizedRoot === undefined || openPath === undefined || privateOwner !== undefined || sensitive || await rt.inData?.(realPath)) {
    throw new Error('File outside workspace')
  }
  if (!FILE_EXTENSIONS.has(extname(realPath).toLowerCase())) throw new Error('Unsupported file format')
  const bytes = await readBoundedFile(authorizedRoot, openPath, maxBytes)
  return {
    name: basename(realPath).replaceAll('\r', '').replaceAll('\n', '').replaceAll('\0', '').replaceAll('/', '').replaceAll('\\', '') || 'file',
    mime: MIME_BY_EXT.get(extname(realPath).toLowerCase()) ?? 'application/octet-stream',
    bytes,
    size: bytes.length,
  }
}
