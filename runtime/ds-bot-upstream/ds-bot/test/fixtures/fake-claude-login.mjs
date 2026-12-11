// Fake Claude Code for login tests. Speaks the documented console-login shape:
// it prints an https authorization URL as plain text and waits for the user.
// See login-cli-core.mjs for the shared state machine and behavior knobs.
import { CLI_DEFAULTS, runLoginCli } from './login-cli-core.mjs'

await runLoginCli('CLAUDE', CLI_DEFAULTS.CLAUDE)
