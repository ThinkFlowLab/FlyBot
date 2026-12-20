// Locate a local Chromium-compatible browser executable for standalone Bot Browser
// launches (when no Electron desktop CDP relay is available).
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { posix, win32 } from 'node:path'

const require = createRequire(import.meta.url)

const NO_BROWSER_REASON = 'No local Chromium-compatible browser was found. Install Chrome, Edge, or Chromium, run "npx playwright-core install chromium", or use the DS Bot desktop app.'

let cachedPlaywrightExecutablePath = undefined

function systemChromiumCandidates(platform = process.platform, env = process.env, home = homedir()) {
  if (platform === 'darwin') {
    const apps = ['/Applications', home ? posix.join(home, 'Applications') : ''].filter(Boolean)
    const rels = [
      'Google Chrome.app/Contents/MacOS/Google Chrome',
      'Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      'Brave Browser.app/Contents/MacOS/Brave Browser',
      'Chromium.app/Contents/MacOS/Chromium',
      'Google Chrome Beta.app/Contents/MacOS/Google Chrome Beta',
      'Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary',
      'Google Chrome Dev.app/Contents/MacOS/Google Chrome Dev',
    ]
    const out = []
    for (const root of apps) {
      for (const rel of rels) out.push(posix.join(root, rel))
    }
    return out
  }
  if (platform === 'win32') {
    const roots = [
      env.PROGRAMFILES ?? env.ProgramFiles,
      env['PROGRAMFILES(X86)'] ?? env['ProgramFiles(x86)'],
      env.LOCALAPPDATA ?? env.LocalAppData,
    ].filter(Boolean)
    const rels = [
      'Google\\Chrome\\Application\\chrome.exe',
      'Microsoft\\Edge\\Application\\msedge.exe',
      'BraveSoftware\\Brave-Browser\\Application\\brave.exe',
      'Chromium\\Application\\chrome.exe',
      'Google\\Chrome Beta\\Application\\chrome.exe',
      'Google\\Chrome SxS\\Application\\chrome.exe',
    ]
    const out = []
    for (const root of roots) {
      for (const rel of rels) out.push(win32.join(root, rel))
    }
    return out
  }
  return [
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/microsoft-edge',
    '/usr/bin/microsoft-edge-stable',
    '/usr/bin/brave-browser',
    '/opt/google/chrome/chrome',
    '/snap/bin/chromium',
    '/usr/local/bin/chromium',
  ]
}

export function findSystemChromiumExecutable({ platform = process.platform, env = process.env, home = homedir(), exists = existsSync } = {}) {
  for (const candidate of systemChromiumCandidates(platform, env, home)) {
    if (exists(candidate)) return candidate
  }
  return null
}

// `npx playwright-core install --only-shell chromium` installs `chromium_headless_shell-<rev>`
// next to `chromium-<rev>` without creating the full `chromium-<rev>` binary. Derive the
// sibling shell paths from Playwright's public `chromium.executablePath()` string.
export function playwrightHeadlessShellExists(playwrightExecutablePath, { platform = process.platform, exists = existsSync } = {}) {
  if (typeof playwrightExecutablePath !== 'string' || !playwrightExecutablePath) return false
  const match = playwrightExecutablePath.match(/^(.+[/\\])chromium-(\d+)[/\\]/)
  if (!match) return false
  const joinPath = platform === 'win32' ? win32.join : posix.join
  const shellDir = `${match[1]}chromium_headless_shell-${match[2]}`
  const candidates = platform === 'darwin'
    ? [
      joinPath(shellDir, 'chrome-headless-shell-mac-arm64', 'chrome-headless-shell'),
      joinPath(shellDir, 'chrome-headless-shell-mac-x64', 'chrome-headless-shell'),
      joinPath(shellDir, 'chrome-mac', 'headless_shell'),
    ]
    : platform === 'win32'
      ? [
        joinPath(shellDir, 'chrome-headless-shell-win64', 'chrome-headless-shell.exe'),
        joinPath(shellDir, 'chrome-win', 'headless_shell.exe'),
      ]
      : [
        joinPath(shellDir, 'chrome-headless-shell-linux64', 'chrome-headless-shell'),
        joinPath(shellDir, 'chrome-headless-shell-linux-arm64', 'chrome-headless-shell'),
        joinPath(shellDir, 'chrome-linux', 'headless_shell'),
      ]
  return candidates.some(candidate => exists(candidate))
}

export function defaultPlaywrightExecutablePath() {
  if (cachedPlaywrightExecutablePath !== undefined) return cachedPlaywrightExecutablePath
  for (const pkg of ['playwright', 'playwright-core']) {
    try {
      const mod = require(pkg)
      const exe = mod?.chromium?.executablePath?.()
      if (typeof exe === 'string' && exe) {
        cachedPlaywrightExecutablePath = exe
        return exe
      }
    } catch { /* try next package */ }
  }
  cachedPlaywrightExecutablePath = null
  return null
}

export function resolveBrowserLaunch({
  executablePath,
  headless = true,
  playwrightExecutablePath,
  platform = process.platform,
  env = process.env,
  home = homedir(),
  exists = existsSync,
} = {}) {
  if (typeof executablePath === 'string' && executablePath.trim() !== '') {
    if (exists(executablePath)) return { ok: true, executablePath, headless, source: 'config' }
    return { ok: false, reason: `Configured browserExecutablePath does not exist: ${executablePath}` }
  }

  const hasFullPlaywright = typeof playwrightExecutablePath === 'string' && playwrightExecutablePath !== '' && exists(playwrightExecutablePath)
  const hasHeadlessShell = playwrightHeadlessShellExists(playwrightExecutablePath, { platform, exists })

  if (headless) {
    if (hasHeadlessShell) {
      return { ok: true, executablePath: undefined, headless: true, source: 'playwright' }
    }
    // Modern Playwright launches `chromium_headless_shell` by default when `headless: true`
    // and no `executablePath` is passed. If only full Playwright Chromium is installed, pass
    // its path explicitly so launch does not fail looking for the missing headless shell.
    if (hasFullPlaywright) {
      return { ok: true, executablePath: playwrightExecutablePath, headless: true, source: 'playwright-full' }
    }
    const systemExe = findSystemChromiumExecutable({ platform, env, home, exists })
    if (systemExe) return { ok: true, executablePath: systemExe, headless: true, source: 'system' }
    return { ok: false, reason: NO_BROWSER_REASON }
  }

  if (hasFullPlaywright) {
    return { ok: true, executablePath: undefined, headless: false, source: 'playwright' }
  }
  const systemExe = findSystemChromiumExecutable({ platform, env, home, exists })
  if (systemExe) return { ok: true, executablePath: systemExe, headless: false, source: 'system' }
  if (hasHeadlessShell) {
    return { ok: true, executablePath: undefined, headless: true, source: 'playwright-headless-shell' }
  }
  return { ok: false, reason: NO_BROWSER_REASON }
}

// Fast startup availability check: avoids synchronously loading `playwright-core` when
// an explicit executablePath or system Chromium-family browser already exists.
export function checkLocalBrowserAvailable({
  executablePath,
  headless = true,
  platform = process.platform,
  env = process.env,
  home = homedir(),
  exists = existsSync,
  getPlaywrightExecutablePath = defaultPlaywrightExecutablePath,
} = {}) {
  if (typeof executablePath === 'string' && executablePath.trim() !== '') {
    return resolveBrowserLaunch({ executablePath, headless, playwrightExecutablePath: null, platform, env, home, exists })
  }
  const systemExe = findSystemChromiumExecutable({ platform, env, home, exists })
  if (systemExe) {
    return { ok: true, executablePath: systemExe, headless, source: 'system' }
  }
  return resolveBrowserLaunch({
    executablePath,
    headless,
    playwrightExecutablePath: getPlaywrightExecutablePath(),
    platform,
    env,
    home,
    exists,
  })
}
