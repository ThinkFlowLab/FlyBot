// Fake Codex CLI for login tests: device flow by default (codex login
// --device-auth prints a verification URL plus a user code), browser flow with
// a loopback hint when CODEX_FAKE_FLOW=browser.
import { CLI_DEFAULTS, runLoginCli } from './login-cli-core.mjs'

await runLoginCli('CODEX', CLI_DEFAULTS.CODEX)
