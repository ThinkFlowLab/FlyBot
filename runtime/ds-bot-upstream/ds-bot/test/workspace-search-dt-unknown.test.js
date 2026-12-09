import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import fsp from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { test } from 'node:test'
import { createWorkspaceSearcher } from '../src/host/workspace-search.js'

// Filesystems without `d_type` (NFS, SMB, FUSE, overlayfs, older XFS, some container
// mounts) report every readdir entry as DT_UNKNOWN: isFile(), isDirectory() and
// isSymbolicLink() are all false. These tests wrap `readdir` so every dirent inside the
// test workspace looks exactly like that, deterministically, on any host filesystem.
const unknownDirent = name => ({
  name,
  isFile: () => false,
  isDirectory: () => false,
  isSymbolicLink: () => false,
  isBlockDevice: () => false,
  isCharacterDevice: () => false,
  isFIFO: () => false,
  isSocket: () => false,
})

const withinRoot = (inner, outer) => inner === outer || inner.startsWith(outer.endsWith(sep) ? outer : outer + sep)

const patchReaddirUnknown = (t, root) => {
  const real = fsp.readdir
  fsp.readdir = async (path, options) => {
    const entries = await real(path, options)
    if (options?.withFileTypes === true && withinRoot(String(path), root)) {
      return entries.map(entry => unknownDirent(entry.name))
    }
    return entries
  }
  syncBuiltinESMExports()
  t.after(() => {
    fsp.readdir = real
    syncBuiltinESMExports()
  })
}

const workspace = (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-ws-dtu-'))
  t.after(() => { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }) })
  return realpathSync.native(dir)
}

const createSearcher = () => createWorkspaceSearcher({
  withinRoot,
  isProtectedData: async () => false,
})

// Drains every batch of one search into a single entry list plus the final result.
const searchAll = async (searcher, opts) => {
  const entries = []
  let searchId = ''
  let result
  for (let guard = 0; guard < 500; guard += 1) {
    result = await searcher.search({ ...opts, searchId, batchMs: 10 })
    entries.push(...result.entries)
    if (result.done) return { entries, result }
    searchId = result.searchId
  }
  assert.fail('search must terminate')
}

test('DT_UNKNOWN dirents still honor .gitignore for files, dirs and dir-only rules', async (t) => {
  const root = workspace(t)
  writeFileSync(join(root, '.gitignore'), 'build/\n*.log\n')
  mkdirSync(join(root, 'build'))
  writeFileSync(join(root, 'build', 'output.txt'), 'x')
  writeFileSync(join(root, 'debug.log'), 'x')
  writeFileSync(join(root, 'keep.txt'), 'x')
  mkdirSync(join(root, 'src'))
  writeFileSync(join(root, 'src', 'app.js'), 'x')
  writeFileSync(join(root, 'src', 'notes.log'), 'x')
  patchReaddirUnknown(t, root)

  const searcher = createSearcher()
  const search = async query => (await searchAll(searcher, { realRoot: root, query })).entries

  assert.deepEqual((await search('keep')).map(e => e.path), ['keep.txt'])
  assert.deepEqual((await search('app')).map(e => e.path), ['src/app.js'])
  assert.equal((await search('output')).length, 0, 'files inside an ignored directory must stay hidden')
  assert.equal((await search('build')).length, 0, 'an ignored directory itself must stay hidden')
  assert.equal((await search('debug')).length, 0, 'a root-level *.log file must be ignored')
  assert.equal((await search('notes')).length, 0, 'a nested *.log file must be ignored')

  const control = await searchAll(searcher, { realRoot: root, query: 'output', respectGitignore: false })
  assert.equal(control.entries.length, 1, 'control: the file exists and is findable without .gitignore')
})

test('DT_UNKNOWN dirents honor dir-only rules: `dist/` ignores the directory but not dist.txt', async (t) => {
  const root = workspace(t)
  writeFileSync(join(root, '.gitignore'), 'dist/\n')
  mkdirSync(join(root, 'dist'))
  writeFileSync(join(root, 'dist', 'bundle.js'), 'x')
  writeFileSync(join(root, 'dist.txt'), 'x')
  patchReaddirUnknown(t, root)

  const searcher = createSearcher()
  const { entries, result } = await searchAll(searcher, { realRoot: root, query: 'dist' })
  assert.deepEqual(entries.map(e => e.path), ['dist.txt'])
  assert.equal(result.scannedFiles, 1, 'the ignored directory must never be descended into')
})

test('DT_UNKNOWN dirents honor nested .gitignore files in descended directories', async (t) => {
  const root = workspace(t)
  mkdirSync(join(root, 'sub'))
  writeFileSync(join(root, 'sub', '.gitignore'), 'secret.txt\n')
  writeFileSync(join(root, 'sub', 'secret.txt'), 'x')
  writeFileSync(join(root, 'sub', 'visible.txt'), 'x')
  patchReaddirUnknown(t, root)

  const searcher = createSearcher()
  assert.equal((await searchAll(searcher, { realRoot: root, query: 'secret' })).entries.length, 0)
  const visible = await searchAll(searcher, { realRoot: root, query: 'visible' })
  assert.deepEqual(visible.entries.map(e => e.path), ['sub/visible.txt'])
})

test('DT_UNKNOWN dirents produce the same results as known-type dirents', async (t) => {
  const root = workspace(t)
  writeFileSync(join(root, '.gitignore'), '*.log\nignored-dir/\n')
  mkdirSync(join(root, 'ignored-dir'))
  writeFileSync(join(root, 'ignored-dir', 'alpha.txt'), 'x')
  mkdirSync(join(root, 'real-dir'))
  writeFileSync(join(root, 'real-dir', 'alpha.txt'), 'x')
  writeFileSync(join(root, 'alpha.log'), 'x')
  writeFileSync(join(root, 'alpha.md'), 'x')

  const baseline = await searchAll(createSearcher(), { realRoot: root, query: 'alpha' })
  assert.ok(baseline.entries.length > 0, 'baseline sanity: something matches')

  patchReaddirUnknown(t, root)
  const unknown = await searchAll(createSearcher(), { realRoot: root, query: 'alpha' })
  assert.deepEqual(
    unknown.entries.map(e => [e.path, e.kind]),
    baseline.entries.map(e => [e.path, e.kind]),
  )
  assert.equal(unknown.result.scannedFiles, baseline.result.scannedFiles)
  assert.equal(unknown.result.scannedDirs, baseline.result.scannedDirs)
})

test('DT_UNKNOWN symlinked directories are never listed or descended, even inside the root', async (t) => {
  const root = workspace(t)
  mkdirSync(join(root, 'real'))
  writeFileSync(join(root, 'real', 'file-in-real.txt'), 'x')
  try {
    symlinkSync(join(root, 'real'), join(root, 'linkdir'))
  } catch {
    t.skip('symlinks unavailable on this platform')
    return
  }
  patchReaddirUnknown(t, root)

  const { entries, result } = await searchAll(createSearcher(), { realRoot: root, query: 'file-in-real' })
  assert.deepEqual(entries.map(e => e.path), ['real/file-in-real.txt'], 'the file is reachable exactly once, via the real directory')
  assert.equal(result.scannedDirs, 2, 'only root and real/ are scanned; the symlinked directory is not descended')
})

test('DT_UNKNOWN symlink cycles and escapes neither loop nor leak outside the root', async (t) => {
  const root = workspace(t)
  const outsideDir = mkdtempSync(join(tmpdir(), 'dsb-ws-dtu-out-'))
  t.after(() => { rmSync(outsideDir, { recursive: true, force: true }) })
  writeFileSync(join(outsideDir, 'secret-outside.txt'), 'x')
  writeFileSync(join(root, 'target-file.txt'), 'x')
  try {
    symlinkSync(outsideDir, join(root, 'escape-link'))
    symlinkSync(root, join(root, 'cycle'))
  } catch {
    t.skip('symlinks unavailable on this platform')
    return
  }
  patchReaddirUnknown(t, root)

  const { entries, result } = await searchAll(createSearcher(), { realRoot: root, query: 'target' })
  assert.deepEqual(entries.map(e => e.path), ['target-file.txt'])
  assert.equal(result.done, true)
  assert.equal(result.scannedDirs, 1, 'a symlink cycle must be skipped, not descended until maxDepth')

  const broad = await searchAll(createSearcher(), { realRoot: root, query: 'secret' })
  assert.equal(broad.entries.length, 0, 'nothing outside the root leaks through an escaping symlink')
  assert.equal(broad.result.scannedDirs, 1)
})

test('DT_UNKNOWN dangling symlinks are skipped silently', async (t) => {
  const root = workspace(t)
  writeFileSync(join(root, 'anchor-file.txt'), 'x')
  try {
    symlinkSync(join(root, 'does-not-exist'), join(root, 'anchor-dangling'))
  } catch {
    t.skip('symlinks unavailable on this platform')
    return
  }
  patchReaddirUnknown(t, root)

  const { entries, result } = await searchAll(createSearcher(), { realRoot: root, query: 'anchor' })
  assert.deepEqual(entries.map(e => e.path), ['anchor-file.txt'])
  assert.deepEqual(result.incompleteReasons, [], 'a dangling symlink is not an incomplete-result condition')
})

test('an ENOENT/EACCES race during the DT_UNKNOWN lstat fallback skips the entry gracefully', async (t) => {
  const root = workspace(t)
  writeFileSync(join(root, 'race-a.txt'), 'x')
  writeFileSync(join(root, 'race-b.txt'), 'x')
  patchReaddirUnknown(t, root)

  const realLstat = fsp.lstat
  fsp.lstat = async (path, options) => {
    if (String(path) === join(root, 'race-a.txt')) {
      throw Object.assign(new Error('simulated race'), { code: 'ENOENT' })
    }
    return realLstat(path, options)
  }
  syncBuiltinESMExports()
  t.after(() => {
    fsp.lstat = realLstat
    syncBuiltinESMExports()
  })

  const { entries, result } = await searchAll(createSearcher(), { realRoot: root, query: 'race' })
  assert.deepEqual(entries.map(e => e.path), ['race-b.txt'], 'the vanished entry is skipped, the rest still surfaces')
  assert.equal(result.done, true)
})

test('known-type dirents never pay for the DT_UNKNOWN lstat fallback', async (t) => {
  const root = workspace(t)
  mkdirSync(join(root, 'sub'))
  writeFileSync(join(root, 'sub', 'perf-file.txt'), 'x')
  writeFileSync(join(root, 'perf-file.txt'), 'x')

  const realLstat = fsp.lstat
  let lstatCalls = 0
  fsp.lstat = async (path, options) => {
    if (withinRoot(String(path), root)) lstatCalls += 1
    return realLstat(path, options)
  }
  syncBuiltinESMExports()
  t.after(() => {
    fsp.lstat = realLstat
    syncBuiltinESMExports()
  })

  const { entries } = await searchAll(createSearcher(), { realRoot: root, query: 'perf-file' })
  assert.equal(entries.length, 2)
  assert.equal(lstatCalls, 0, 'normal filesystems with known d_type must not incur extra lstat calls')
})

test('#3051: readdir({ withFileTypes: true }) failing mid-scan falls back to plain readdir + per-entry lstat without dropping healthy siblings', async (t) => {
  const root = workspace(t)
  writeFileSync(join(root, 'healthy-a.txt'), 'x')
  writeFileSync(join(root, 'healthy-b.txt'), 'x')
  writeFileSync(join(root, 'vanished.txt'), 'x')

  // Simulate Node 24's internal lstat on a DT_UNKNOWN entry failing inside
  // readdir({ withFileTypes: true }) with ENOENT while plain readdir(dir) still
  // lists the directory and per-entry lstat fails only on the vanished entry.
  const realReaddir = fsp.readdir
  const realLstat = fsp.lstat
  fsp.readdir = async (path, options) => {
    if (options?.withFileTypes === true && String(path) === root) {
      throw Object.assign(new Error('ENOENT: no such file or directory, lstat vanished.txt'), { code: 'ENOENT' })
    }
    return realReaddir(path, options)
  }
  fsp.lstat = async (path, options) => {
    if (String(path) === join(root, 'vanished.txt')) {
      throw Object.assign(new Error('ENOENT: vanished'), { code: 'ENOENT' })
    }
    return realLstat(path, options)
  }
  syncBuiltinESMExports()
  t.after(() => {
    fsp.readdir = realReaddir
    fsp.lstat = realLstat
    syncBuiltinESMExports()
  })

  const { entries, result } = await searchAll(createSearcher(), { realRoot: root, query: 'healthy' })
  assert.deepEqual(entries.map(e => e.path), ['healthy-a.txt', 'healthy-b.txt'], 'healthy siblings must still be returned when withFileTypes fails on one vanishing entry')
  assert.equal(result.done, true)
  assert.equal(result.incomplete, false, 'a single vanishing entry must not mark the search incomplete')
  assert.deepEqual(result.incompleteReasons, [])

  // Same recovery when withFileTypes fails with EACCES on one unreadable entry: healthy
  // siblings still surface, and the single unreadable entry marks permission incompleteness.
  fsp.readdir = async (path, options) => {
    if (options?.withFileTypes === true && String(path) === root) {
      throw Object.assign(new Error('EACCES: permission denied, lstat vanished.txt'), { code: 'EACCES' })
    }
    return realReaddir(path, options)
  }
  fsp.lstat = async (path, options) => {
    if (String(path) === join(root, 'vanished.txt')) {
      throw Object.assign(new Error('EACCES: denied'), { code: 'EACCES' })
    }
    return realLstat(path, options)
  }
  syncBuiltinESMExports()

  const denied = await searchAll(createSearcher(), { realRoot: root, query: 'healthy' })
  assert.deepEqual(denied.entries.map(e => e.path), ['healthy-a.txt', 'healthy-b.txt'])
  assert.equal(denied.result.incomplete, true)
  assert.deepEqual(denied.result.incompleteReasons, ['permission'])
})
