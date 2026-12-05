import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs'
import { lstat, open as openFile, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { test } from 'node:test'
import { approvedRealDirectory, drainFileHandle, openFileWithinRoot, readFileWithinRoot, rootedAccessPath, sameRealEntry } from '../src/host/safe-file.js'

const fixture = (t, name) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), `dsb-safe-file-${name}-`)))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }))
  return root
}

test('readFileWithinRoot serves files whose name starts with two dots inside the workspace', async (t) => {
  const root = fixture(t, 'dotdot')
  writeFileSync(join(root, '..draft.png'), 'png bytes')
  writeFileSync(join(root, 'normal.txt'), 'normal')
  mkdirSync(join(root, '..configs'), { recursive: true })
  writeFileSync(join(root, '..configs', 'a.png'), 'nested')

  const draft = await readFileWithinRoot(root, join(root, '..draft.png'), 1024)
  assert.equal(draft.toString(), 'png bytes')
  const nested = await readFileWithinRoot(root, join(root, '..configs', 'a.png'), 1024)
  assert.equal(nested.toString(), 'nested')
  const normal = await readFileWithinRoot(root, join(root, 'normal.txt'), 1024)
  assert.equal(normal.toString(), 'normal')

  // Real parent traversal still fails: the escape fix must not reopen `../`.
  writeFileSync(join(root, '..', `outside-${Date.now()}.txt`), 'outside')
  await assert.rejects(
    () => readFileWithinRoot(join(root, '..configs'), join(root, 'normal.txt'), 1024),
    error => error?.safeFileReason === 'outside',
  )
})

test('drainFileHandle rejects a truncated short read and a growing file, and serves the stable content', async (t) => {
  const root = fixture(t, 'drain')
  const target = join(root, 'drain.bin')
  const original = Buffer.alloc(64 * 1024, 'x')
  writeFileSync(target, original)
  const openTarget = async () => {
    const handle = await openFile(target, 'r')
    t.after(() => handle.close().catch(() => {}))
    return handle
  }

  // The handle's stat snapshot is the pre-truncation size while the file itself
  // is already shorter: exactly the mid-read truncation the fence must reject.
  const truncatedHandle = await openTarget()
  truncateSync(target, 3)
  await assert.rejects(
    () => drainFileHandle(truncatedHandle, { size: original.length }, 1024 * 1024),
    error => error?.safeFileReason === 'changed',
  )
  await truncatedHandle.close().catch(() => {})

  // A file that grows past the verified size is also a concurrent change.
  writeFileSync(target, original)
  const growingHandle = await openTarget()
  writeFileSync(target, Buffer.concat([original, Buffer.from('more')]))
  await assert.rejects(
    () => drainFileHandle(growingHandle, { size: original.length }, 1024 * 1024),
    error => error?.safeFileReason === 'changed',
  )
  await growingHandle.close().catch(() => {})

  // A stable file drains whole; a file already short at stat time serves the
  // truncated content legitimately, since no drift happened after verification.
  writeFileSync(target, original)
  const stableHandle = await openTarget()
  const stable = await drainFileHandle(stableHandle, { size: original.length }, 1024 * 1024)
  assert.equal(stable.length, original.length)
  assert.equal(stable.equals(original), true)
  await stableHandle.close().catch(() => {})

  writeFileSync(target, 'abc')
  const shortHandle = await openTarget()
  const short = await drainFileHandle(shortHandle, { size: 3 }, 1024 * 1024)
  assert.equal(short.toString(), 'abc')
  await shortHandle.close().catch(() => {})
})

test('readFileWithinRoot never serves a partial read of a concurrently truncated file', async (t) => {
  if (process.platform === 'win32') {
    t.skip('in-place truncate timing differs on Windows')
    return
  }
  const root = fixture(t, 'truncate')
  const target = join(root, 'shrinking.bin')
  const original = Buffer.alloc(8 * 1024 * 1024, 'x')

  // Truncate in place at staggered moments around the open/read window. Any
  // linearization is legitimate: the full content (truncation after the read),
  // exactly the truncated prefix (truncation before the open-time stat), or a
  // `changed` failure (truncation landed between the verified stat and the end
  // of the read). The regression being pinned down is a *partial* read of some
  // other length served as if it were the verified file. Rounds that hit the
  // window exercise the fix; rounds that miss it still assert the invariant.
  for (let round = 0; round < 40; round += 1) {
    writeFileSync(target, original)
    const truncated = original.subarray(0, 3).toString()
    const attempt = readFileWithinRoot(root, target, 16 * 1024 * 1024).then(
      bytes => bytes.toString(),
      error => error?.safeFileReason,
    )
    for (let beat = 0; beat < round % 4; beat += 1) await new Promise(resolve => setImmediate(resolve))
    truncateSync(target, 3)
    const outcome = await attempt
    if (outcome !== 'changed') {
      assert.ok(
        outcome === original.toString() || outcome === truncated,
        `partial read of ${outcome.length} bytes served for a concurrently truncated file`,
      )
    }
  }

  // A stable file is still served whole.
  writeFileSync(target, original)
  const stable = await readFileWithinRoot(root, target, 16 * 1024 * 1024)
  assert.equal(stable.length, original.length)
  assert.equal(stable.equals(original), true)
})

test('approvedRealDirectory and reads tolerate a case-only spelling of a real workspace', async (t) => {
  if (process.platform !== 'darwin' && process.platform !== 'win32') {
    t.skip('case-insensitive filesystem behavior is a macOS/Windows concern')
    return
  }
  const root = fixture(t, 'casefold')
  const workspace = join(root, 'WorkSpace')
  mkdirSync(workspace, { recursive: true })
  writeFileSync(join(workspace, 'Plot.PNG'), 'png bytes')

  // APFS (default, case-insensitive) accepts the differently-cased spelling and
  // realpath reports the on-disk casing. The entry itself is verified by lstat
  // and inode, so a case-only difference must not be read as an escape.
  const disk = await realpath(workspace)
  const swapped = workspace.split(sep).map((segment) => {
    if (segment !== 'WorkSpace') return segment
    return 'WORKSPACE'
  }).join(sep)
  const spelledRoot = await realpath(swapped).catch(() => undefined)
  if (spelledRoot !== disk) {
    t.skip('this volume is case-sensitive')
    return
  }

  const approved = await approvedRealDirectory(swapped)
  assert.equal(approved, disk)
  const bytes = await readFileWithinRoot(approved, join(approved, 'plot.png'), 1024)
  assert.equal(bytes.toString(), 'png bytes')
  const viaSwappedRoot = await readFileWithinRoot(swapped, join(swapped, 'plot.png'), 1024)
  assert.equal(viaSwappedRoot.toString(), 'png bytes')

  // On a case-sensitive spelling where the entry truly does not exist the read fails.
  await assert.rejects(
    () => readFileWithinRoot(approved, join(approved, 'missing.png'), 1024),
    error => error?.safeFileReason === 'not-found',
  )
})

test('readFileWithinRoot still rejects symlink escapes and outside paths', async (t) => {
  const root = fixture(t, 'escape')
  const outside = join(root, '..', `dsb-safe-outside-${Date.now()}`)
  mkdirSync(outside, { recursive: true })
  t.after(() => rmSync(outside, { recursive: true, force: true, maxRetries: 5 }))
  writeFileSync(join(outside, 'secret.txt'), 'secret')
  try {
    symlinkSync(join(outside, 'secret.txt'), join(root, 'link.txt'), 'file')
  } catch (error) {
    t.skip(`symlink unavailable: ${error.message}`)
    return
  }
  await assert.rejects(
    () => readFileWithinRoot(root, join(root, 'link.txt'), 1024),
    error => error?.safeFileReason === 'not-found',
  )
  await assert.rejects(
    () => readFileWithinRoot(root, join(outside, 'secret.txt'), 1024),
    error => error?.safeFileReason === 'outside',
  )
  await assert.rejects(
    () => readFileWithinRoot(root, join(root, '..', 'x.txt'), 1024),
    error => error?.safeFileReason === 'outside',
  )
})

test('openFileWithinRoot hands back a readable handle for a verified workspace file', async (t) => {
  const root = fixture(t, 'handle')
  writeFileSync(join(root, 'note.txt'), 'via handle')
  const { handle, stat } = await openFileWithinRoot(root, join(root, 'note.txt'))
  try {
    assert.equal(stat.isFile(), true)
    const buffer = Buffer.alloc(stat.size)
    await handle.read(buffer, 0, stat.size, 0)
    assert.equal(buffer.toString(), 'via handle')
  } finally {
    await handle.close()
  }
})

test('sameRealEntry accepts verified Windows 8.3 short-name aliases and blocks reparse, subst, UNC, and non-8.3 redirects', async () => {
  const statOf = (ino, { symlink = false } = {}) => ({ dev: 42, ino, isSymbolicLink: () => symlink })
  const makeWinFs = ({ inodes = new Map(), symlinks = new Set(), junctions = new Set(), realpaths = new Map() } = {}) => ({
    platform: 'win32',
    lstat: async (target) => {
      const key = target.toLowerCase()
      if (!inodes.has(key)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
      return statOf(inodes.get(key), { symlink: symlinks.has(key) })
    },
    readlink: async (target) => {
      const key = target.toLowerCase()
      if (symlinks.has(key) || junctions.has(key)) return 'C:\\outside'
      throw Object.assign(new Error('EINVAL'), { code: 'EINVAL' })
    },
    realpath: async (target) => {
      const key = target.toLowerCase()
      if (!realpaths.has(key)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
      return realpaths.get(key)
    },
  })

  // 1. Typical Windows 8.3 short-name path (`RUNNER~1` -> `runneradmin`) + mixed casing + drive-letter casing.
  const normalWin = makeWinFs({
    inodes: new Map([
      ['c:\\work', 100],
      ['c:\\work\\runner~1', 101],
      ['c:\\work\\runneradmin', 101],
      ['c:\\work\\runner~1\\appdata\\local\\temp\\work', 150],
      ['c:\\work\\runneradmin\\appdata\\local\\temp\\work', 150],
      ['c:\\work\\runner~1\\appdata\\local\\temp\\work\\report~1.pdf', 202],
      ['c:\\work\\runneradmin\\appdata\\local\\temp\\work\\report-final.pdf', 202],
    ]),
    realpaths: new Map([
      ['c:\\work', 'C:\\Work'],
      ['c:\\work\\runner~1', 'C:\\Work\\runneradmin'],
      ['c:\\work\\runner~1\\appdata\\local\\temp\\work', 'C:\\Work\\runneradmin\\AppData\\Local\\Temp\\work'],
      ['c:\\work\\runner~1\\appdata\\local\\temp\\work\\report~1.pdf', 'C:\\Work\\runneradmin\\AppData\\Local\\Temp\\work\\report-final.pdf'],
    ]),
  })
  assert.equal(
    await sameRealEntry(
      'c:\\Work\\report.pdf',
      'C:\\Work\\report.pdf',
      normalWin,
    ),
    true,
  )
  assert.equal(
    await sameRealEntry(
      'C:\\Work\\RUNNER~1\\AppData\\Local\\Temp\\work\\report.pdf',
      'C:\\Work\\runneradmin\\AppData\\Local\\Temp\\work\\report.pdf',
      normalWin,
    ),
    true,
  )
  assert.equal(
    await sameRealEntry(
      'c:\\work\\runner~1\\AppData\\Local\\Temp\\WORK\\REPORT~1.PDF',
      'C:\\Work\\runneradmin\\AppData\\Local\\Temp\\work\\report-final.pdf',
      normalWin,
    ),
    true,
  )

  // 2. A Windows junction or symlink whose name mimics an 8.3 short name is rejected.
  const junctionWin = makeWinFs({
    inodes: new Map([
      ['c:\\work\\evil~1', 301],
      ['c:\\work\\victim', 301],
    ]),
    junctions: new Set(['c:\\work\\evil~1']),
    realpaths: new Map([['c:\\work\\evil~1', 'C:\\Work\\victim']]),
  })
  assert.equal(
    await sameRealEntry('C:\\Work\\EVIL~1\\secret.pdf', 'C:\\Work\\victim\\secret.pdf', junctionWin),
    false,
  )
  const symlinkWin = makeWinFs({
    inodes: new Map([
      ['c:\\work\\evil~1', 301],
      ['c:\\work\\victim', 301],
    ]),
    symlinks: new Set(['c:\\work\\evil~1']),
    realpaths: new Map([['c:\\work\\evil~1', 'C:\\Work\\victim']]),
  })
  assert.equal(
    await sameRealEntry('C:\\Work\\EVIL~1\\secret.pdf', 'C:\\Work\\victim\\secret.pdf', symlinkWin),
    false,
  )

  // 3. Different inode, non-8.3 segment swap, subst drive, depth change, and UNC are all rejected.
  const mismatchedInode = makeWinFs({
    inodes: new Map([
      ['c:\\work\\runner~1', 101],
      ['c:\\work\\runneradmin', 999],
    ]),
    realpaths: new Map([['c:\\work\\runner~1', 'C:\\Work\\runneradmin']]),
  })
  assert.equal(
    await sameRealEntry('C:\\Work\\RUNNER~1\\a.pdf', 'C:\\Work\\runneradmin\\a.pdf', mismatchedInode),
    false,
  )
  assert.equal(
    await sameRealEntry('C:\\Work\\approved-parent\\extra', 'C:\\Work\\outside\\extra', normalWin),
    false,
  )
  assert.equal(
    await sameRealEntry('Z:\\work\\report.pdf', 'C:\\work\\report.pdf', normalWin),
    false,
  )
  assert.equal(
    await sameRealEntry('C:\\RUNNER~1\\report.pdf', 'C:\\Work\\runneradmin\\report.pdf', normalWin),
    false,
  )
  assert.equal(
    await sameRealEntry('\\\\server\\share\\RUNNER~1\\a.pdf', '\\\\server\\share\\runneradmin\\a.pdf', normalWin),
    false,
  )

  // 4. POSIX never applies Windows 8.3 short-name tolerance.
  assert.equal(
    await sameRealEntry('/tmp/RUNNER~1/a.pdf', '/tmp/runneradmin/a.pdf', { ...normalWin, platform: 'linux' }),
    false,
  )
  assert.equal(
    await sameRealEntry('/tmp/RUNNER~1/a.pdf', '/tmp/runneradmin/a.pdf', { ...normalWin, platform: 'darwin' }),
    false,
  )
})

test('rootedAccessPath and sameRealEntry prevent case-sensitive volume path confusion and case-only ancestor symlinks', async (t) => {
  const root = fixture(t, 'case-sensitive-sim')
  const realParent = join(root, 'real')
  const aliasParent = join(root, 'alias')
  const upperDir = join(realParent, 'Reports')
  const lowerDir = join(realParent, 'reports')
  const dirStat = ino => ({ dev: 7, ino, isDirectory: () => true, isSymbolicLink: () => false })
  const symStat = ino => ({ dev: 7, ino, isDirectory: () => false, isSymbolicLink: () => true })

  // Simulated case-sensitive volume: `Reports` (ino 100) and `reports` (ino 200) are distinct directories.
  const caseSensitiveRealpaths = new Map([
    [resolve(upperDir), resolve(upperDir)],
    [resolve(lowerDir), resolve(lowerDir)],
    [resolve(aliasParent, 'Reports'), resolve(upperDir)],
    [resolve(aliasParent, 'reports'), resolve(lowerDir)],
    [resolve(aliasParent), resolve(realParent)],
  ])
  const caseSensitiveStats = new Map([
    [resolve(upperDir), dirStat(100)],
    [resolve(lowerDir), dirStat(200)],
  ])
  const makeDeps = (platform, { stats = caseSensitiveStats, realpaths = caseSensitiveRealpaths } = {}) => ({
    platform,
    lstat: async (target) => {
      const hit = stats.get(target)
      if (!hit) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
      return hit
    },
    realpath: async (target) => {
      const hit = realpaths.get(target)
      if (!hit) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
      return hit
    },
  })

  for (const platform of ['darwin', 'win32']) {
    // Distinct `reports` reached through an alias must never rewrite into workspace `Reports`.
    assert.equal(
      await rootedAccessPath(join(aliasParent, 'reports', 'summary.pdf'), upperDir, upperDir, makeDeps(platform)),
      undefined,
    )
    // Exact matching `Reports` reached through the same alias still rewrites into `Reports`.
    assert.equal(
      await rootedAccessPath(join(aliasParent, 'Reports', 'summary.pdf'), upperDir, upperDir, makeDeps(platform)),
      resolve(upperDir, 'summary.pdf'),
    )
    // A case-only spelling difference whose `lstat` proves the same directory inode still matches.
    const sameInodeStats = new Map([
      [resolve(upperDir), dirStat(100)],
      [resolve(lowerDir), dirStat(100)],
    ])
    assert.equal(
      await rootedAccessPath(
        join(aliasParent, 'reports', 'summary.pdf'),
        upperDir,
        upperDir,
        makeDeps(platform, { stats: sameInodeStats }),
      ),
      resolve(upperDir, 'summary.pdf'),
    )
  }

  // Case-only ancestor symlink on a case-sensitive macOS volume must be rejected by sameRealEntry.
  const darwinSymlink = {
    platform: 'darwin',
    lstat: async (target) => {
      if (target === '/Vol/Reports') return symStat(301)
      if (target === '/Vol/reports') return dirStat(200)
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
    },
    realpath: async (target) => (target === '/Vol/Reports' ? '/Vol/reports' : target),
  }
  assert.equal(await sameRealEntry('/Vol/Reports/sub', '/Vol/reports/sub', darwinSymlink), false)

  // Case-only ancestor junction on Windows must be rejected by sameRealEntry.
  const winJunction = {
    platform: 'win32',
    lstat: async (target) => {
      if (target === 'C:\\Vol\\Reports') return dirStat(301)
      if (target === 'C:\\Vol\\reports') return dirStat(200)
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
    },
    readlink: async (target) => {
      if (target === 'C:\\Vol\\Reports') return 'C:\\Vol\\reports'
      throw Object.assign(new Error('EINVAL'), { code: 'EINVAL' })
    },
    realpath: async (target) => (target === 'C:\\Vol\\Reports' ? 'C:\\Vol\\reports' : target),
  }
  assert.equal(await sameRealEntry('C:\\Vol\\Reports\\sub', 'C:\\Vol\\reports\\sub', winJunction), false)

  // Two distinct case-differing real directories (different inodes) are rejected by sameRealEntry.
  const distinctDirs = {
    platform: 'darwin',
    lstat: async (target) => {
      if (target === '/Vol/Reports') return dirStat(100)
      if (target === '/Vol/reports') return dirStat(200)
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
    },
    realpath: async target => target,
  }
  assert.equal(await sameRealEntry('/Vol/Reports/sub', '/Vol/reports/sub', distinctDirs), false)

  // Case-only hard-linked file (same inode, distinct canonical realpath) is rejected.
  const hardLink = {
    platform: 'darwin',
    lstat: async () => ({ dev: 7, ino: 400, isDirectory: () => false, isSymbolicLink: () => false }),
    realpath: async target => target,
  }
  assert.equal(await sameRealEntry('/Vol/Report.pdf', '/Vol/report.pdf', hardLink), false)

  // Legitimate case-insensitive alias (non-symlink, same inode, realpath matches disk) is accepted.
  const caseInsensitiveMac = {
    platform: 'darwin',
    lstat: async () => dirStat(500),
    realpath: async target => (target === '/Vol/REPORTS' ? '/Vol/Reports' : target),
  }
  assert.equal(await sameRealEntry('/Vol/REPORTS/sub', '/Vol/Reports/sub', caseInsensitiveMac), true)
})

test('real case-sensitive filesystem blocks cross-case rootedAccessPath confusion and case-only ancestor symlinks', async (t) => {
  const root = fixture(t, 'case-sensitive-real')
  const upper = join(root, 'Reports')
  const lower = join(root, 'reports')
  mkdirSync(upper, { recursive: true })
  mkdirSync(lower, { recursive: true })
  const upperStat = await lstat(upper)
  const lowerStat = await lstat(lower)
  if (upperStat.dev === lowerStat.dev && upperStat.ino === lowerStat.ino) {
    t.skip('this volume is case-insensitive')
    return
  }
  writeFileSync(join(upper, 'summary.pdf'), 'workspace copy')
  writeFileSync(join(lower, 'summary.pdf'), 'extra copy')

  const alias = join(root, 'alias')
  const linkTarget = join(root, 'linkcase')
  const linkSub = join(linkTarget, 'sub')
  mkdirSync(linkSub, { recursive: true })
  writeFileSync(join(linkSub, 'note.txt'), 'secret')
  const linkAlias = join(root, 'LinkCase')
  try {
    symlinkSync(root, alias, 'dir')
    symlinkSync(linkTarget, linkAlias, 'dir')
  } catch (error) {
    t.skip(`directory symlink unavailable: ${error.message}`)
    return
  }

  // Neither the host platform nor darwin case-folding mode may mistake `reports` for `Reports`.
  assert.equal(await rootedAccessPath(join(alias, 'reports', 'summary.pdf'), upper, upper), undefined)
  assert.equal(
    await rootedAccessPath(join(alias, 'reports', 'summary.pdf'), upper, upper, { platform: 'darwin' }),
    undefined,
  )
  assert.equal(await rootedAccessPath(join(alias, 'Reports', 'summary.pdf'), upper, upper), join(upper, 'summary.pdf'))

  // A case-only ancestor symlink (`LinkCase` -> `linkcase`) must be rejected even though `sub` is a real directory.
  const viaCaseLink = join(linkAlias, 'sub')
  assert.equal(await approvedRealDirectory(viaCaseLink), undefined)
  assert.equal(await sameRealEntry(viaCaseLink, linkSub, { platform: 'darwin' }), false)
  await assert.rejects(
    () => readFileWithinRoot(viaCaseLink, join(viaCaseLink, 'note.txt'), 1024),
    error => error?.safeFileReason === 'outside',
  )
})
