import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { dirname } from 'node:path'

// Refuse only renames into this directory, leaving the host's other writes alone.
export function busyRename(t, directory, failures = 1, error = Object.assign(new Error('file is busy'), { code: 'EPERM' })) {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')
  const rename = fs.renameSync
  let attempts = 0
  const patch = t.mock.method(fs, 'renameSync', (from, to) => {
    if (dirname(to) === directory) {
      attempts += 1
      if (attempts <= failures) throw error
    }
    return rename(from, to)
  })
  Object.defineProperty(process, 'platform', { value: 'win32' })
  syncBuiltinESMExports()
  t.after(() => {
    patch.mock.restore()
    syncBuiltinESMExports()
    Object.defineProperty(process, 'platform', platform)
  })
  return () => attempts
}
