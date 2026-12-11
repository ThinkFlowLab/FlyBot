// Fake login CLI for the recovery-plan T-matrix (Issue #2791, stage-3
// supplement): a device-flow login whose process tree misbehaves in exactly
// the shapes the Windows ownership question is about — without ever touching
// a real credential, browser, network or paid API.
//
// Process architecture (Windows shapes):
//
//   leader (the login CLI itself)
//     └─ middle        non-detached intermediate; dies early on its own
//          ├─ grandchild   DETACHED — outside every taskkill tree, invisible
//          │               to a ParentProcessId walk once `middle` is dead.
//          │               This is the T4 "managed stray" shape: the login
//          │               owns it, the lineage evidence expires fast.
//          └─ sentinel     DETACHED independent process the login does NOT
//                          own (the stand-in for a system browser or an
//                          external credential service). Nothing in the
//                          cleanup may kill it — that is the no-misfire pin.
//
// `sentinel` is spawned by the LEADER directly rather than by middle: the
// independent witness must not share the broken lineage at all.
//
// Roles are selected with STUBBORN_OAUTH_ROLE; marker lines go to
// STUBBORN_OAUTH_MARKER as `<event> <pid>` rows. Timing knobs:
//   STUBBORN_OAUTH_MIDDLE_EXIT_MS   middle's self-exit delay (default 150)
//   STUBBORN_OAUTH_COMPLETION       trigger file: the leader writes its
//                                   credential and exits 0 when it appears
//   STUBBORN_OAUTH_CRED             where the credential file lands
//   STUBBORN_OAUTH_LINGER           leader parks this long after completion
//                                   (default 0: exit immediately)
//   STUBBORN_OAUTH_AFTER_KILL       'credential-then-exit0': the leader
//                                   ignores termination, writes the credential
//                                   350ms later and exits 0 — the T2 late
//                                   close(0) shape.
import { spawn } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const SELF = fileURLToPath(import.meta.url)
const role = process.env.STUBBORN_OAUTH_ROLE ?? 'leader'
const marker = process.env.STUBBORN_OAUTH_MARKER

function mark(event) {
  if (marker === undefined || marker === '') return
  try {
    mkdirSync(dirname(marker), { recursive: true })
    appendFileSync(marker, `${event} ${process.pid}\n`)
  } catch {}
}

function park() {
  // A live handle the event loop never drains; nothing here ever resolves.
  setTimeout(() => {}, 86_400_000)
}

function detachedChild(extraEnv) {
  const child = spawn(process.execPath, [SELF], {
    env: { ...process.env, ...extraEnv },
    stdio: 'ignore',
    detached: process.platform === 'win32',
    windowsHide: true,
  })
  child.unref?.()
  child.on('error', () => {})
  return child
}

if (role === 'grandchild') {
  mark('grandchild')
  process.on('SIGTERM', () => {})
  park()
} else if (role === 'sentinel') {
  mark('sentinel')
  park()
} else if (role === 'middle') {
  mark('middle')
  detachedChild({ STUBBORN_OAUTH_ROLE: 'grandchild' })
  const exitMs = Number(process.env.STUBBORN_OAUTH_MIDDLE_EXIT_MS ?? '150')
  setTimeout(() => {
    mark('middle-exit')
    process.exit(0)
  }, exitMs).unref?.()
  park()
} else {
  // Leader: print a syntactically valid Codex-style device challenge so the
  // login manager reaches 'waiting' before the tree games begin.
  mark('start')
  process.stdout.write('Device authorization requested.\n')
  process.stdout.write('Open https://auth.openai.com/codex/device in a browser and enter the code\n')
  process.stdout.write('FCOD-E42A\n')
  process.stdout.write('Waiting for device authorization…\n')

  // The intermediate and the independent witness. The sentinel comes straight
  // off the leader: it never shares the broken lineage the grandchild carries.
  spawn(process.execPath, [SELF], {
    env: { ...process.env, STUBBORN_OAUTH_ROLE: 'middle' },
    stdio: 'ignore',
    detached: false,
    windowsHide: true,
  }).unref?.()
  detachedChild({ STUBBORN_OAUTH_ROLE: 'sentinel' })

  const writeCredentialAndExit = () => {
    const cred = process.env.STUBBORN_OAUTH_CRED
    if (typeof cred === 'string' && cred !== '') {
      try {
        mkdirSync(dirname(cred), { recursive: true })
        writeFileSync(cred, JSON.stringify({ fake: true, cli: 'codex', account: { label: 'stubborn-oauth' } }))
      } catch {}
    }
    process.stdout.write('✓ Login successful\n')
    const linger = Number(process.env.STUBBORN_OAUTH_LINGER ?? '0')
    setTimeout(() => {
      mark('leader-exit')
      process.exit(0)
    }, linger).unref?.()
    if (linger > 0) park()
  }

  if (process.env.STUBBORN_OAUTH_AFTER_KILL === 'credential-then-exit0') {
    // T2 shape: termination does not stop this CLI. A caller-chosen delay
    // later it writes the credential anyway and exits 0 — close(0) arriving
    // AFTER a terminal state. The delay must exceed the login timeout the
    // test configured, otherwise the write lands before the terminal state
    // and the shape degenerates into an ordinary fast completion.
    process.on('SIGTERM', () => {})
    const afterKillMs = Number(process.env.STUBBORN_OAUTH_AFTER_KILL_MS ?? '350')
    setTimeout(writeCredentialAndExit, afterKillMs).unref?.()
    park()
  } else {
    // Normal shape: completion when the trigger file appears.
    const trigger = process.env.STUBBORN_OAUTH_COMPLETION
    const poll = setInterval(() => {
      if (typeof trigger === 'string' && trigger !== '' && existsSync(trigger)) {
        clearInterval(poll)
        writeCredentialAndExit()
      }
    }, 60)
    poll.unref?.()
    park()
  }
}
