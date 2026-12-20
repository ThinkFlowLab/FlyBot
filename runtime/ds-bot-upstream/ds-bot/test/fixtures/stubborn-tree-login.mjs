// Fake login CLI whose process tree misbehaves like a real one that a bare
// SIGTERM cannot take down (Hiro round-3 finding 4): the LEADER spawns a
// descendant that installs a no-op SIGTERM handler and lingers forever. On
// POSIX the leader itself exits almost immediately, exactly the ordering that
// disarms a naive SIGKILL escalation keyed on the leader's exit — the cleanup
// layer must therefore prove the process GROUP is dead, not just the leader.
// On Windows taskkill /T /F is forceful and signal ignorance means nothing;
// the tree relationship is what carries the assertion there.
//
// Both processes append `descendant <pid>` / `start <pid>` style lines to
// STUBBORN_TREE_MARKER so tests can watch liveness pid by pid. Nothing here
// touches a real credential, network or paid API.
import { spawn } from 'node:child_process'
import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const SELF = fileURLToPath(import.meta.url)

const role = process.env.STUBBORN_ROLE ?? 'leader'
const marker = process.env.STUBBORN_TREE_MARKER

function mark(event) {
  if (marker === undefined || marker === '') return
  try {
    mkdirSync(dirname(marker), { recursive: true })
    appendFileSync(marker, `${event} ${process.pid}\n`)
  } catch {}
}

if (role === 'descendant') {
  mark('descendant')
  // The whole point of the fixture: a POSIX SIGTERM does not end this process.
  process.on('SIGTERM', () => {})
  // Park on a live handle so the event loop never drains.
  setTimeout(() => {}, 86_400_000)
} else {
  mark('start')
  // Hiro round-4 finding 3 shape: on Windows a DETACHED descendant escapes
  // taskkill /T's tree entirely AND survives the console teardown that kills a
  // non-detached child when its leader exits. Only that combination lets the
  // Windows leader-first regression shape exist at all: leader dead, descendant
  // alive, and no tree primitive left that could ever reach it. POSIX keeps the
  // non-detached same-group descendant — the process-group proof already
  // carries that half.
  const detachedDescendant = process.platform === 'win32' && process.env.STUBBORN_DETACHED_DESCENDANT === '1'
  const child = spawn(process.execPath, [SELF], {
    env: { ...process.env, STUBBORN_ROLE: 'descendant' },
    stdio: 'ignore',
    // Same process group as the leader on POSIX: the leader is the detached
    // group owner, and the cleanup escalation must reach this pid through the
    // group, never by tracking it directly. On Windows a non-detached child is
    // inside taskkill /T's tree — exactly what the Windows half of the test
    // exercises. (A console-attached child whose leader EXITS dies with the
    // console teardown, so the leader-exit regression shape is POSIX-only —
    // unless STUBBORN_DETACHED_DESCENDANT deliberately opts out of the tree.)
    detached: detachedDescendant,
    windowsHide: true,
  })
  child.unref?.()
  child.on('error', () => {})

  if ((process.env.STUBBORN_LEADER_EXIT_MS ?? '') !== '') {
    // POSIX regression shape: the leader leaves early, on its own. Whatever
    // the cleanup layer keyed on the leader must not conclude the tree is down.
    setTimeout(() => {
      mark('leader-exit')
      process.exit(0)
    }, Number(process.env.STUBBORN_LEADER_EXIT_MS)).unref?.()
  }

  // Emit a syntactically valid Codex-style device challenge first, so the
  // login manager parses a real 'waiting' state before the tree games begin.
  process.stdout.write('Device authorization requested.\n')
  process.stdout.write('Open https://auth.openai.com/codex/device in a browser and enter the code\n')
  process.stdout.write('FCOD-E42A\n')
  process.stdout.write('Waiting for device authorization…\n')

  // Park like the descendant unless the leader-exit mode above already owns
  // the lifetime. An unsettled TLA would exit the process, so use a handle.
  setTimeout(() => {}, 86_400_000)
}
