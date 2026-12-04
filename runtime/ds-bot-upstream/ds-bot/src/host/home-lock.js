// One writer per plugin home. dsh Web and dsh Desktop share ~/.dsh, and each host keeps
// the team in memory and writes state.json whole, so two hosts at once would undo each
// other's changes. The first host to load takes `state.lock`; a second one only reads.
//
// The lock is a small JSON file (pid, host, a random token) whose mtime the holder bumps
// on a timer. A live holder on the same host needs both: a process that still runs under
// that pid and a heartbeat fresher than `staleMs` — or, when the heartbeat is older than
// that, proof that the pid is still the very process that wrote the lock. The heartbeat
// alone cannot tell a holder whose event loop is stalled (heavy load, a laptop waking
// from sleep before the first beat lands) from a crashed one, and taking the lock from a
// stalled-but-alive holder gives two writers at once — the worst outcome. So the holder
// records the kernel identity of its process in the lock (`pidStart`): the starttime field
// of /proc on Linux, `ps lstart` read at a fixed timezone on macOS, the kernel UTC start
// time from PowerShell on Windows. A pid reused by a later process cannot keep that
// identity. And where the identity cannot be read at all while the pid is alive — an
// overloaded machine that times the probe out, restricted permissions — the probe stays
// conservative and leaves the lock alone: a truly dead holder fails the pid check itself,
// so the lock is still freed at once and this never deadlocks. Only a lock with no
// identity in it at all (written before this existed) falls back to the heartbeat alone.
// The token, not the pid, decides ownership: a holder that finds another token has lost
// the lock.
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFileSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { hostname } from 'node:os'
import { win32 } from 'node:path'

export function pidAlive(pid) {
  // POSIX treats 0 (current process group) and negative pids (process groups / all
  // signalable processes) as special targets where kill(pid, 0) always succeeds.
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // EPERM: the process exists but belongs to someone else.
    return error?.code === 'EPERM'
  }
}

// The 22nd field of /proc/<pid>/stat, the process start time in clock ticks since boot:
// stable for the life of one process and different for any later process that reuses the
// pid. The command in parentheses may itself contain spaces and closing parentheses, so
// the fields after it count from the LAST ')'. Field 3 (fields[0]) is the kernel run
// state: an unreaped zombie ('Z') or dead ('X'/'x') process still succeeds kill(pid, 0)
// and keeps its original starttime, so it returns null (confirmed exited) rather than
// the start time or undefined.
export function procStatStart(stat, pid) {
  if (typeof stat !== 'string' || !stat.startsWith(`${pid} (`)) return undefined
  const close = stat.lastIndexOf(')')
  if (close === -1) return undefined
  const fields = stat.slice(close + 1).trim().split(/\s+/)
  const state = fields[0]
  const start = fields[19]
  if (start === undefined || !/^\d+$/.test(start)) return undefined
  if (state === 'Z' || state === 'X' || state === 'x') return null
  return start
}

// `ps -o state=,lstart=` prints one line: the BSD run-state flags followed by the
// process start time. A dead or foreign pid makes ps print nothing and exit nonzero; an
// unreaped zombie still succeeds kill(pid, 0) and prints its original start time under a
// state starting with 'Z', which returns null (confirmed exited) so takeover is not
// blocked until the parent reaps it.
export function psLstart(output) {
  if (typeof output !== 'string') return undefined
  const trimmed = output.trim()
  if (trimmed === '') return undefined
  const match = /^(\S+)\s+(.+)$/.exec(trimmed)
  if (match === null) return undefined
  const [, state, start] = match
  if (state[0] === 'Z') return null
  return start
}

// `(Get-Process -Id <pid>).StartTime.ToFileTimeUtc()` is the kernel start time in 100ns
// ticks since 1601 UTC: timezone- and locale-free, stable for the life of one process.
// Checking HasExited and ObjectNotFound catches exited processes (even while an open
// handle keeps the pid alive); Win32 Access Denied (code 5) catches pid reuse by a
// higher-privilege or SYSTEM service (e.g. svchost.exe) so it never deadlocks the lock,
// while timeouts or missing shells still return undefined (fail-closed). The absolute
// powershell.exe under SystemRoot goes first, a bare one is the fallback for a machine
// whose SystemRoot a minimal image or sandbox does not carry — and only a missing shell
// (ENOENT) earns that fallback: a probe the shell answered, a timeout (ETIMEDOUT, a
// killed probe) or any other failure means the identity cannot be known, never that the
// process exited, so it stays undefined and the bare shell is not pointlessly retried.
// -NoLogo and -NoProfile shave the banner and the profile scripts off the start, but the
// first PowerShell on a machine still cold-starts the CLR, which under boot load or on a
// loaded CI runner takes seconds — far past a heartbeat-sized timeout. This probe only
// ever runs when a lock is claimed, the import checks the old team, or a stale lock is
// probed for takeover, never on a heartbeat, so it carries the real cold-start budget.
const POWERSHELL_PROBE_MS = 10_000
function powershellFileTime(pid, execFile = execFileSync) {
  const command = `try { $p = Get-Process -Id ${pid} -ErrorAction Stop; if ($p.HasExited) { 'EXITED' } else { $p.StartTime.ToFileTimeUtc() } } catch { $e = $_.Exception; while ($null -ne $e -and $null -ne $e.InnerException) { $e = $e.InnerException }; if ($_.CategoryInfo.Category -eq 'ObjectNotFound') { 'EXITED' } elseif (($e -is [System.ComponentModel.Win32Exception] -and $e.NativeErrorCode -eq 5) -or $e -is [System.UnauthorizedAccessException]) { 'DENIED' } else { throw } }`
  const options = { encoding: 'utf8', timeout: POWERSHELL_PROBE_MS, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }
  const shell = process.env.SystemRoot
    ? win32.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    : 'powershell.exe'
  const candidates = shell === 'powershell.exe' ? [shell] : [shell, 'powershell.exe']
  for (const candidate of candidates) {
    try {
      const trimmed = execFile(candidate, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', command], options).trim()
      if (trimmed === 'EXITED' || trimmed === 'DENIED') return null
      return /^\d+$/.test(trimmed) ? trimmed : undefined
    } catch (error) {
      if (error?.code !== 'ENOENT' || candidate === 'powershell.exe') return undefined
    }
  }
  return undefined
}

// The kernel identity of `pid` on this machine: a non-empty string for a live process,
// null when the kernel confirms the process has exited (an unreaped zombie) or belongs to
// a higher-privilege service on Windows, or undefined where it cannot be known (an
// unsupported platform, a timed-out probe, no /proc). Linux reads one pure-memory file;
// macOS forks ps once per claim and per rare stale-lock probe — never on a fresh
// heartbeat path; Windows pays one cold-starting PowerShell for the same rare cases. The
// pid must be a positive integer: it ends up in a file path and a shell command line. The
// `execFile` seam exists for tests; callers pass nothing and get node's execFileSync.
export function processStartDefault(platform, pid, { execFile = execFileSync } = {}) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return undefined
  try {
    if (platform === 'linux' || platform === 'android') {
      return procStatStart(readFileSync(`/proc/${pid}/stat`, 'utf8'), pid)
    }
    if (platform === 'darwin') {
      const output = execFile('ps', ['-o', 'state=,lstart=', '-p', String(pid)], {
        // ps itself starts in milliseconds, but on a runner crawling under load even that
        // can stall past a heartbeat-sized timeout — and this fork never runs hot.
        encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'],
        // LC_ALL pins the date format, but not the timezone: a machine that changes its
        // timezone (or lives through a DST jump) would print a different string for the
        // very same process, and the probe would misread a live holder as a reused pid.
        env: { ...process.env, LC_ALL: 'C', TZ: 'UTC0' },
      })
      return psLstart(output)
    }
    if (platform === 'win32') {
      const start = powershellFileTime(pid, execFile)
      return typeof start === 'string' ? `win:${start}` : start
    }
  } catch {}
  return undefined
}

// A quit that ends the process without running the plugin's cleanup (a shutdown
// timeout, a signal handler that exits) still lets go of the lock: an exit listener
// deletes the file this process wrote, and only while its token is still in it, so a
// host that lost the lock never erases the new holder's.
const held = new Set()
process.once('exit', () => {
  for (const release of held) {
    try { release() } catch {}
  }
})

export function homeLock(path, {
  staleMs = 60_000,
  beatMs = 15_000,
  host = hostname(),
  pid = process.pid,
  isAlive = pidAlive,
  now = Date.now,
  platform = process.platform,
  processStart = processStartDefault,
} = {}) {
  const token = randomUUID()
  let timer
  let ownStart
  let startKnown = false

  // undefined: no lock file; null: a file that does not parse (being written right now).
  const read = () => {
    try {
      return JSON.parse(readFileSync(path, 'utf8'))
    } catch (error) {
      return error?.code === 'ENOENT' ? undefined : null
    }
  }
  const age = () => {
    try { return now() - statSync(path).mtimeMs } catch { return Infinity }
  }
  const startOf = (target) => {
    try {
      const start = processStart(platform, target)
      if (start === null) return null
      return typeof start === 'string' && start !== '' ? start : undefined
    } catch {
      return undefined
    }
  }
  // This process's identity, asked once per held lock: on macOS and Windows it costs a
  // fork, and the answer never changes for the life of the process. Only a successful
  // read is cached — one that failed may succeed at the next claim. And only a real own
  // pid (or a caller that injects its own processStart) pays the fork at all: a made-up
  // pid, as in tests, never spawns ps or PowerShell.
  const ownProcessStart = () => {
    if (!startKnown && (pid === process.pid || processStart !== processStartDefault)) {
      const start = startOf(pid)
      if (typeof start === 'string') {
        ownStart = start
        startKnown = true
      }
    }
    return ownStart
  }

  const live = (holder) => {
    if (holder === undefined) return false
    if (holder === null) return age() < staleMs
    if (holder.host !== host) return age() < staleMs
    if (holder.pid === pid) return false
    if (!isAlive(holder.pid)) return false
    if (age() < staleMs) return true
    // The pid is alive but the heartbeat stopped: either the holder is stalled (heavy
    // load, a machine just woken), it is dead and an unrelated process now owns the pid,
    // or it exited and sits unreaped as a zombie (where kill(pid, 0) still succeeds).
    // Only the process identity can tell them apart, and when the lock records one the
    // probe decides fully: null means confirmed exited (zombie), a match means the very
    // process is still running, a mismatch a reused pid. An identity that cannot be read
    // at all (undefined — a machine so loaded that ps or PowerShell times out, restricted
    // permissions) is no evidence of death either, so the probe stays conservative and
    // never takes the lock from a live pid: a truly dead holder fails the pid check above,
    // freeing the lock at once without deadlock.
    if (typeof holder.pidStart === 'string' && holder.pidStart !== '') {
      const start = startOf(holder.pid)
      if (start === null) return false
      if (start === undefined) return isAlive(holder.pid)
      return start === holder.pidStart
    }
    // A lock from before process identities: the heartbeat alone decides, as it always did.
    return false
  }
  const owns = () => read()?.token === token

  const beat = () => {
    if (!owns()) {
      stop()
      return
    }
    const time = new Date(now())
    try { utimesSync(path, time, time) } catch {}
  }
  const stop = () => {
    if (timer !== undefined) clearInterval(timer)
    timer = undefined
  }

  // Take the lock if it is free or its holder is gone. Returns undefined when this
  // process holds it, else what the lock file says about the holder.
  function claim() {
    if (owns()) return undefined
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        // The process identity is read at most once per process — the one fork on macOS
        // and Windows — when the lock is written, never per heartbeat.
        const record = { pid, host, token, since: now() }
        const start = ownProcessStart()
        if (start !== undefined) record.pidStart = start
        writeFileSync(path, JSON.stringify(record), { flag: 'wx' })
        stop()
        timer = setInterval(beat, beatMs)
        timer.unref?.()
        held.add(release)
        return undefined
      } catch (error) {
        if (error?.code !== 'EEXIST') throw error
      }
      const holder = read()
      if (live(holder)) return holder ?? {}
      const current = read()
      const unchanged = holder === null
        ? current === null
        : holder?.token !== undefined
          ? current?.token === holder.token
          : JSON.stringify(current) === JSON.stringify(holder)
      if (unchanged) {
        try { unlinkSync(path) } catch {}
      }
    }
    return read() ?? {}
  }

  function release() {
    stop()
    held.delete(release)
    if (owns()) {
      try { unlinkSync(path) } catch {}
    }
  }

  return { claim, owns, release, read }
}
