// Fake Grok CLI for login tests: device flow (grok login --device-auth),
// oauth/browser flow when GROK_FAKE_FLOW=browser. Credentials honor GROK_HOME
// and GROK_AUTH_PATH exactly the way the real CLI does, so profile isolation
// rules can be tested without touching real accounts.
import { CLI_DEFAULTS, runLoginCli } from './login-cli-core.mjs'

await runLoginCli('GROK', CLI_DEFAULTS.GROK)
