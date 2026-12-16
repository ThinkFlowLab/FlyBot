// Subprocess driver for the expires-before-URL regression test. It runs the
// real AccountManager against the fake codex CLI in its 'expires-first'
// scenario — the expiry line arrives before any URL — and prints how far the
// login got. The parent test inspects this process's exit: if the line parser
// throws while writing to a challenge object that does not exist yet, the
// exception escapes the data-event handler and this process dies with code 1
// and a TypeError on stderr, which the parent reports as the bug.
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { AccountManager } from '../../src/host/local-agents/accounts.js'
import { spawnAgent } from '../../src/host/local-agents/discover.js'
import { engineOf } from '../../src/host/local-agents/engines.js'

const [root, home] = process.argv.slice(2)
const executable = process.env.DRIVER_EXECUTABLE
const trigger = join(root, 'global-home', 'codex-complete.trigger')

const manager = new AccountManager({
  scan: async () => {},
  specForRoute: (route) => {
    const found = engineOf(route, [], [], { home })
    if (found === undefined) return undefined
    return {
      ...found,
      env: {
        ...found.env,
        CODEX_HOME: join(root, 'global-home'),
        CODEX_FAKE_SCENARIO: 'expires-first',
        CODEX_FAKE_TIMEOUT_MS: '20000',
      },
    }
  },
  executableForBase: () => executable,
  warn: () => {},
  invalidateRoute: async () => {},
  spawnCommand: (exe, args, opts) => spawnAgent(exe, args, opts),
  probeSignIn: async () => null,
})

const report = { waiting: false, completed: false, error: undefined }
const deadline = Date.now() + 15_000
try {
  await manager.beginLogin('local-codex-cli')
  // Complete the login as soon as the challenge is up: the wait loop below
  // would otherwise sit out the full fake timeout.
  const poll = setInterval(() => {
    try { writeFileSync(trigger, 'done') } catch {}
  }, 300)
  while (Date.now() < deadline) {
    const status = await manager.loginStatus('local-codex-cli')
    if (status.state === 'waiting' || (status.state === 'starting' && status.url !== undefined)) report.waiting = true
    if (status.state === 'complete' || status.state === 'completed') { report.completed = true; break }
    if (status.state === 'failed' || status.state === 'expired') { report.error = status.error; break }
    await new Promise(r => setTimeout(r, 100))
  }
  clearInterval(poll)
} catch (error) {
  report.error = `driver error: ${error.message}`
}
manager.dispose()
console.log(`DRIVER-RESULT ${JSON.stringify(report)}`)
