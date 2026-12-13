// Opens a workspace file through the exact directory chain that authorized it,
// then reads only from the already-open descriptor.
import { constants } from 'node:fs'
import { lstat, open, readlink, realpath } from 'node:fs/promises'
import { isAbsolute, join, posix, relative, resolve, sep, win32 } from 'node:path'
import { within } from './folders.js'

const makeError = (reason, message) => Object.assign(new Error(message), { safeFileReason: reason })
const outside = () => makeError('outside', 'File outside workspace')
const notFound = () => makeError('not-found', 'File not found')
const changed = () => makeError('changed', 'File changed while reading')

const noFollow = constants.O_NOFOLLOW ?? 0
const directoryOnly = constants.O_DIRECTORY ?? 0
const nonBlock = process.platform === 'win32' ? 0 : constants.O_NONBLOCK ?? 0
const DIRECTORY_FLAGS = constants.O_RDONLY | directoryOnly | noFollow
const LEAF_FLAGS = constants.O_RDONLY | noFollow | nonBlock
const WINDOWS_UNC = /^[\\/]{2}/

// Map a user-written path into the canonical authorized root without resolving
// symlinks inside that root. Absolute access through a configured root alias is
// rewritten to the canonical root; every segment below it remains visible to lstat.
export const rootedPath = (input, root, realRoot = root) => {
  const canonicalRoot = resolve(realRoot)
  const text = String(input ?? '')
  if (!isAbsolute(text)) return resolve(canonicalRoot, text)
  const absolute = resolve(text)
  if (within(absolute, canonicalRoot)) return absolute
  const configuredRoot = resolve(root)
  if (configuredRoot !== canonicalRoot && within(absolute, configuredRoot)) {
    return resolve(canonicalRoot, relative(configuredRoot, absolute))
  }
  return undefined
}

// The spelling of an authorized root can itself cross symlinks above the root
// (`/var` on macOS, or a configured workspace alias). Find the shallowest
// ancestor spelling that really is the root, then preserve every suffix segment
// below it verbatim so symlinked directories inside the root still fail lstat.
export const rootedAccessPath = async (input, root, realRoot = root, {
  platform = process.platform,
  lstat: lstatFn = lstat,
  realpath: realpathFn = realpath,
} = {}) => {
  const canonicalRoot = resolve(realRoot)
  const direct = rootedPath(input, root, canonicalRoot)
  if (direct !== undefined || !isAbsolute(String(input ?? ''))) return direct
  const canonicalDisk = await realpathFn(canonicalRoot).catch(() => undefined)
  if (typeof canonicalDisk !== 'string') return undefined
  const absolute = resolve(input)
  const matches = []
  let canonicalStat
  const sameDiskDirectory = async (diskAt) => {
    if (diskAt === canonicalDisk) return true
    if (!sameEntrySpelling(diskAt, canonicalDisk, platform)) return false
    if (canonicalStat === undefined) canonicalStat = await lstatFn(canonicalDisk).catch(() => null)
    if (canonicalStat === null || canonicalStat.isDirectory() !== true || canonicalStat.isSymbolicLink()) return false
    const atStat = await lstatFn(diskAt).catch(() => undefined)
    return atStat?.isDirectory() === true && !atStat.isSymbolicLink() && atStat.ino !== 0 && sameInode(atStat, canonicalStat)
  }
  for (let at = absolute; ;) {
    at = resolve(at, '..')
    const diskAt = await realpathFn(at).catch(() => undefined)
    if (typeof diskAt === 'string' && await sameDiskDirectory(diskAt)) matches.push(at)
    if (resolve(at, '..') === at) break
  }
  const rootSpelling = matches.at(-1)
  return rootSpelling === undefined ? undefined : resolve(canonicalRoot, relative(rootSpelling, absolute))
}

// On case-insensitive filesystems (Windows NTFS, default macOS APFS) the disk
// keeps its own spelling while lstat accepts any casing of it. Once the entry
// itself is verified (lstat, not a link, same inode) a difference in letter
// case alone cannot rename the entry to another file, so it is not an escape.
const sameEntrySpelling = (linkSpelling, diskSpelling, platform = process.platform) => diskSpelling === linkSpelling
  || ((platform === 'win32' || platform === 'darwin') && typeof diskSpelling === 'string' && diskSpelling.toLowerCase() === linkSpelling.toLowerCase())

// Windows NTFS 8.3 short names (e.g. `RUNNER~1`, `PROGRA~1`, `REPORT~1.PDF`)
// keep a `~<digits>` stem inside at most 8.3 characters with no spaces.
const WINDOWS_SHORT_NAME = /^[^\s\\/.]{1,8}(?:\.[^\s\\/.]{1,3})?$/
const WINDOWS_SHORT_TILDE = /~\d+(?:\.[^\s\\/.]{1,3})?$/
const isWindowsShortName = segment => WINDOWS_SHORT_NAME.test(segment) && WINDOWS_SHORT_TILDE.test(segment)

const splitAbsolute = (value, pathApi) => {
  const parsed = pathApi.parse(value)
  if (!parsed.root) return undefined
  const rest = value.slice(parsed.root.length)
  const segments = rest === '' ? [] : rest.split(/[\\/]+/).filter(Boolean)
  return { root: parsed.root, segments }
}

const sameInode = (a, b) => a.dev === b.dev && a.ino === b.ino
const closeQuietly = handle => handle.close().catch(() => {})
const closeAll = async (handles) => {
  for (const handle of handles.slice().reverse()) await closeQuietly(handle)
}

// Node lstat does not expose every Windows reparse-tag kind. readlink catches
// junctions and other link-like reparse points that isSymbolicLink misses.
const windowsReparsePoint = async (path, info, { platform = process.platform, readlink: readlinkFn = readlink } = {}) => {
  if (platform !== 'win32') return false
  if (info.isSymbolicLink()) return true
  return readlinkFn(path).then(() => true, () => false)
}

// Both `resolvedAt` and `diskAt` come from `realpath()`, so every segment must
// match exactly; only the Windows drive-letter root may differ in letter case.
const sameCanonicalPrefix = (resolvedAt, diskAt, platform) => {
  if (typeof resolvedAt !== 'string' || resolvedAt === '') return false
  if (resolvedAt === diskAt) return true
  if (platform !== 'win32') return false
  const resolvedParts = splitAbsolute(resolvedAt, win32)
  const expectedParts = splitAbsolute(diskAt, win32)
  if (resolvedParts === undefined || expectedParts === undefined) return false
  return resolvedParts.root.replaceAll('/', '\\').toLowerCase() === expectedParts.root.replaceAll('/', '\\').toLowerCase()
    && resolvedParts.segments.length === expectedParts.segments.length
    && resolvedParts.segments.every((seg, index) => seg === expectedParts.segments[index])
}

// Verifies that `candidate` names the same on-disk entry as `disk = realpath(candidate)`
// without crossing any symlink, junction, mount point, or subst drive. Every segment
// whose spelling differs from `disk` (case-only on macOS/Windows, or a Windows NTFS 8.3
// short name like `RUNNER~1` for `runneradmin`) must be verified as a non-reparse entry
// sharing the exact same inode and canonical prefix as `disk` so case-sensitive volumes
// never bypass symlink checks through a case-differing ancestor link.
export const sameRealEntry = async (candidate, disk, {
  platform = process.platform,
  lstat: lstatFn = lstat,
  readlink: readlinkFn = readlink,
  realpath: realpathFn = realpath,
} = {}) => {
  if (typeof candidate !== 'string' || typeof disk !== 'string' || candidate === '' || disk === '') return false
  if (candidate === disk) return true
  if (platform !== 'win32' && platform !== 'darwin') return false
  if (platform === 'win32' && (WINDOWS_UNC.test(candidate) || WINDOWS_UNC.test(disk))) return false
  const pathApi = platform === 'win32' ? win32 : posix
  const candParts = splitAbsolute(candidate, pathApi)
  const diskParts = splitAbsolute(disk, pathApi)
  if (candParts === undefined || diskParts === undefined) return false
  const sameRoot = platform === 'win32'
    ? candParts.root.replaceAll('/', '\\').toLowerCase() === diskParts.root.replaceAll('/', '\\').toLowerCase()
    : candParts.root === diskParts.root
  if (!sameRoot) return false
  if (candParts.segments.length !== diskParts.segments.length) return false
  let candAt = candParts.root
  let diskAt = diskParts.root
  for (let index = 0; index < candParts.segments.length; index += 1) {
    const candSeg = candParts.segments[index]
    const diskSeg = diskParts.segments[index]
    candAt = pathApi.join(candAt, candSeg)
    diskAt = pathApi.join(diskAt, diskSeg)
    if (candSeg === diskSeg) continue
    const caseOnly = candSeg.toLowerCase() === diskSeg.toLowerCase()
    const shortAlias = platform === 'win32' && isWindowsShortName(candSeg)
    if (!caseOnly && !shortAlias) return false
    const candInfo = await lstatFn(candAt).catch(() => undefined)
    if (candInfo === undefined || candInfo.isSymbolicLink() || await windowsReparsePoint(candAt, candInfo, { platform, readlink: readlinkFn })) {
      return false
    }
    const diskInfo = await lstatFn(diskAt).catch(() => undefined)
    if (diskInfo === undefined || diskInfo.isSymbolicLink() || await windowsReparsePoint(diskAt, diskInfo, { platform, readlink: readlinkFn }) || !sameInode(candInfo, diskInfo)) {
      return false
    }
    const resolvedAt = await realpathFn(candAt).catch(() => undefined)
    if (!sameCanonicalPrefix(resolvedAt, diskAt, platform)) return false
  }
  return true
}

// An extra folder is a root only when the configured path itself is the real
// directory: no symlink leaf and no symlink-containing spelling of it. Returns
// the canonical on-disk spelling so containment checks against `realpath()`
// match even when the configured path used case-folding or Windows 8.3 aliases.
export const approvedRealDirectory = async (dir) => {
  const resolved = resolve(dir)
  const info = await lstat(resolved).catch(() => undefined)
  if (info?.isDirectory() !== true || info.isSymbolicLink() || await windowsReparsePoint(resolved, info)) return undefined
  const realDir = await realpath(resolved).catch(() => undefined)
  return typeof realDir === 'string' && await sameRealEntry(resolved, realDir) ? realDir : undefined
}

const chainFor = async (root, target) => {
  const rootPath = resolve(root)
  const targetPath = resolve(target)
  if (!within(targetPath, rootPath) || targetPath === rootPath) throw outside()
  if (process.platform === 'win32' && (WINDOWS_UNC.test(rootPath) || WINDOWS_UNC.test(targetPath))) throw outside()
  const rootInfo = await lstat(rootPath).catch(() => undefined)
  if (rootInfo?.isDirectory() !== true || rootInfo.isSymbolicLink() || await windowsReparsePoint(rootPath, rootInfo)) throw outside()
  const rel = relative(rootPath, targetPath)
  if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw outside()
  const segments = rel.split(sep).filter(Boolean)
  if (segments.some(segment => segment === '.' || segment === '..')) throw outside()
  const chain = [{ path: rootPath, stat: rootInfo }]
  let at = rootPath
  for (let index = 0; index < segments.length; index += 1) {
    at = join(at, segments[index])
    const info = await lstat(at).catch(() => undefined)
    if (info === undefined) throw notFound()
    const leaf = index === segments.length - 1
    if (leaf) {
      if (!info.isFile() || info.isSymbolicLink() || await windowsReparsePoint(at, info)) throw notFound()
    } else if (info.isSymbolicLink() || !info.isDirectory() || await windowsReparsePoint(at, info)) {
      throw outside()
    }
    chain.push({ path: at, stat: info })
  }
  return chain
}

const segmentsFor = (root, target) => relative(resolve(root), resolve(target)).split(sep).filter(Boolean)

const verifyRealChain = async (chain) => {
  for (const entry of chain) {
    const disk = await realpath(entry.path).catch(() => undefined)
    if (!await sameRealEntry(entry.path, disk ?? '')) throw outside()
  }
}

const verifyPinnedDirectories = async (pinned) => {
  for (const entry of pinned) {
    const info = await entry.handle.stat()
    if (!info.isDirectory() || !sameInode(info, entry.stat)) throw outside()
  }
}

const verifyOpenedChain = async (root, target, handle, before, { pinned = [], kernelPath = false } = {}) => {
  const info = await handle.stat()
  const leaf = before.at(-1)
  if (!info.isFile() || !leaf.stat.isFile() || leaf.stat.isSymbolicLink()) throw notFound()
  if (!sameInode(info, leaf.stat)) throw outside()
  await verifyPinnedDirectories(pinned)
  let after
  try {
    after = await chainFor(root, target)
  } catch {
    throw outside()
  }
  if (after.length !== before.length) throw outside()
  for (let index = 0; index < before.length; index += 1) {
    if (after[index].path !== before[index].path || !sameInode(after[index].stat, before[index].stat)) throw outside()
  }
  await verifyRealChain(after)
  if (kernelPath) {
    const rootEntry = pinned[0]
    const canonicalRoot = rootEntry === undefined
      ? undefined
      : await readlink(`/proc/self/fd/${rootEntry.handle.fd}`).catch(() => undefined)
    const openedPath = await readlink(`/proc/self/fd/${handle.fd}`).catch(() => undefined)
    if (canonicalRoot === undefined || canonicalRoot.endsWith(' (deleted)')
      || openedPath === undefined || openedPath === canonicalRoot
      || openedPath.endsWith(' (deleted)') || !within(openedPath, canonicalRoot)) throw outside()
  }
  return info
}

const directoryHandle = async (handle, entry) => {
  try {
    const info = await handle.stat()
    if (!info.isDirectory() || !sameInode(info, entry.stat)) throw outside()
    return { handle, stat: entry.stat }
  } catch (error) {
    await closeQuietly(handle)
    throw error
  }
}

const openPinnedDirectory = async (entry) => {
  let handle
  try {
    handle = await open(entry.path, DIRECTORY_FLAGS)
  } catch {
    throw outside()
  }
  return directoryHandle(handle, entry)
}

// Linux can use /proc/self/fd/<dirfd>/<segment> as the pure-Node form of
// openat: every intermediate component is opened beneath the already-pinned
// parent directory, not through a replaceable path string.
const openLinuxWithinRoot = async (root, target, before) => {
  const segments = segmentsFor(root, target)
  const pinned = []
  let leafHandle
  let keepLeaf = false
  try {
    const rootHandle = await openPinnedDirectory(before[0])
    pinned.push(rootHandle)
    let parent = rootHandle.handle
    for (let index = 0; index < segments.length; index += 1) {
      const leaf = index === segments.length - 1
      let handle
      try {
        handle = await open(`/proc/self/fd/${parent.fd}/${segments[index]}`, leaf ? LEAF_FLAGS : DIRECTORY_FLAGS)
      } catch {
        throw leaf ? notFound() : outside()
      }
      if (leaf) {
        leafHandle = handle
      } else {
        pinned.push(await directoryHandle(handle, before[index + 1]))
        parent = handle
      }
    }
    if (leafHandle === undefined) throw notFound()
    const stat = await verifyOpenedChain(root, target, leafHandle, before, { pinned, kernelPath: true })
    keepLeaf = true
    return { handle: leafHandle, stat }
  } finally {
    await closeAll(pinned.map(entry => entry.handle))
    if (!keepLeaf && leafHandle !== undefined) await closeQuietly(leafHandle)
  }
}

// Pure Node on macOS has neither openat(dirfd) nor F_GETPATH. Holding every
// ancestor directory open cannot make the leaf open atomic, but pinning those
// inodes and requiring the before/after path chain to match them closes the
// race as far as the platform and the standard library allow.
const openPinnedWithinRoot = async (root, target, before) => {
  const pinned = []
  let leafHandle
  let keepLeaf = false
  try {
    for (const entry of before.slice(0, -1)) pinned.push(await openPinnedDirectory(entry))
    try {
      leafHandle = await open(resolve(target), LEAF_FLAGS)
    } catch {
      throw notFound()
    }
    const stat = await verifyOpenedChain(root, target, leafHandle, before, { pinned })
    keepLeaf = true
    return { handle: leafHandle, stat }
  } finally {
    await closeAll(pinned.map(entry => entry.handle))
    if (!keepLeaf && leafHandle !== undefined) await closeQuietly(leafHandle)
  }
}

const openWindowsWithinRoot = async (root, target, before) => {
  let handle
  try {
    handle = await open(resolve(target), LEAF_FLAGS)
  } catch {
    throw notFound()
  }
  try {
    const stat = await verifyOpenedChain(root, target, handle, before)
    return { handle, stat }
  } catch (error) {
    await closeQuietly(handle)
    throw error
  }
}

export const openFileWithinRoot = async (root, target) => {
  const before = await chainFor(root, target)
  if (process.platform === 'linux') return openLinuxWithinRoot(root, target, before)
  if (process.platform === 'win32') return openWindowsWithinRoot(root, target, before)
  return openPinnedWithinRoot(root, target, before)
}

// Read the verified handle to EOF, treating any content drift since the
// verified stat as a concurrent change: growth past the stat size inflates the
// read beyond the capacity, truncation leaves a short read. Serving either
// would pair the open-time authorization with different content.
export const drainFileHandle = async (handle, info, maxBytes) => {
  if (info.size > maxBytes) throw makeError('too-large', `File over the ${maxBytes}-byte limit`)
  const capacity = Math.min(info.size + 1, maxBytes + 1)
  const buffer = Buffer.alloc(capacity)
  let size = 0
  while (size < capacity) {
    const { bytesRead } = await handle.read(buffer, size, capacity - size, null)
    if (bytesRead === 0) break
    size += bytesRead
  }
  if (size > maxBytes) throw makeError('too-large', `File over the ${maxBytes}-byte limit`)
  if (size < info.size) throw changed()
  if (size === capacity && info.size < maxBytes) throw changed()
  return buffer.subarray(0, size)
}

export const readFileWithinRoot = async (root, target, maxBytes) => {
  const { handle, stat: info } = await openFileWithinRoot(root, target)
  try {
    return await drainFileHandle(handle, info, maxBytes)
  } finally {
    await handle.close()
  }
}
