import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

const scriptPath = fileURLToPath(new URL('../../start.ps1', import.meta.url))
const script = readFileSync(scriptPath, 'utf8')

// The param block, with any parentheses inside the defaults ignored.
function parameterBlock(text) {
  const start = text.indexOf('param(')
  assert.notEqual(start, -1, 'start.ps1 has no param block')
  let depth = 0
  for (let i = start + 'param('.length; i < text.length; i += 1) {
    if (text[i] === '(') depth += 1
    else if (text[i] === ')') {
      if (depth === 0) return text.slice(start + 'param('.length, i)
      depth -= 1
    }
  }
  throw new Error('start.ps1 has an unterminated param block')
}

const parameters = parameterBlock(script)

function namedFunction(text, name) {
  const start = text.indexOf(`function ${name}`)
  assert.notEqual(start, -1, `start.ps1 has no ${name} function`)
  const brace = text.indexOf('{', start)
  assert.notEqual(brace, -1, `${name} has no body`)
  let depth = 0
  for (let i = brace; i < text.length; i += 1) {
    if (text[i] === '{') depth += 1
    else if (text[i] === '}') {
      depth -= 1
      if (depth === 0) return text.slice(start, i + 1)
    }
  }
  throw new Error(`start.ps1 has an unterminated ${name} function`)
}

test('start.ps1 does not evaluate $PSScriptRoot while binding -DataRoot', () => {
  // An advanced script evaluates parameter defaults in the caller's scope, where
  // $PSScriptRoot is empty. The default must be assigned in the script body.
  assert.match(parameters, /\[string\]\$DataRoot\s*=\s*''/)
  assert.doesNotMatch(parameters, /\$PSScriptRoot/)
})

test('start.ps1 assigns and resolves the default data root in the body', () => {
  const body = script.slice(script.indexOf('$ErrorActionPreference'))
  assert.match(body, /if\s*\(\s*-not\s+\$DataRoot\s*\)\s*\{\s*\$DataRoot\s*=\s*'\.ds-bot-local'\s*\}/)
  assert.match(body, /\[IO\.Path\]::IsPathRooted\(\$DataRoot\)/)
  assert.match(body, /\$DataRoot\s*=\s*\[IO\.Path\]::GetFullPath\(\$DataRoot\)/)
})

const powershell = ['pwsh', 'powershell'].find(command => spawnSync(command, ['-NoProfile', '-Command', 'exit 0']).status === 0)
test('start.ps1 parses with PowerShell when available', { skip: powershell === undefined ? 'PowerShell is not installed' : false }, () => {
  const result = spawnSync(powershell, ['-NoProfile', '-Command', [
    '$tokens = $null',
    '$errors = $null',
    '[void][System.Management.Automation.Language.Parser]::ParseFile($env:START_PS1, [ref]$tokens, [ref]$errors)',
    'if ($errors.Count -gt 0) { $errors | ForEach-Object { Write-Error $_.Message }; exit 1 }',
  ].join('; ')], { env: { ...process.env, START_PS1: scriptPath }, encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr || result.stdout)
})

test('start.ps1 installs link dependencies before building the plugin', () => {
  assert.match(script, /\$linkDir\s*=\s*Join-Path\s+\$repo\s+'link'/)
  const installLink = script.indexOf('Install-IfChanged $linkDir')
  const buildPlugin = script.indexOf("Invoke-Npm $plugin @('run', 'build')")
  assert.notEqual(installLink, -1, 'start.ps1 does not install link dependencies')
  assert.notEqual(buildPlugin, -1, 'start.ps1 does not build ds-bot')
  assert.ok(installLink < buildPlugin, 'link dependencies must be installed before building ds-bot')
})

test('start.ps1 sets Medium integrity level on electron dist before starting the app', () => {
  const ensureFn = namedFunction(script, 'Ensure-MediumIntegrity')
  assert.match(ensureFn, /\$local:ErrorActionPreference\s*=\s*'Continue'/)
  assert.doesNotMatch(ensureFn, /2>&1/)
  assert.match(ensureFn, /\*>\s*\$null/)
  assert.match(ensureFn, /\/setintegritylevel\s+'Medium'\s+\/T/)
  assert.match(ensureFn, /if\s*\(\s*\$LASTEXITCODE\s*-ne\s*0\s*\)[\s\S]*Write-Warning/)
  const ensureIntegrity = script.indexOf('Ensure-MediumIntegrity $electronDist')
  const startApp = script.indexOf("Invoke-Npm $appDir @('start')")
  assert.notEqual(ensureIntegrity, -1, 'start.ps1 does not ensure Medium integrity on electron dist')
  assert.notEqual(startApp, -1, 'start.ps1 does not start the app')
  assert.ok(ensureIntegrity < startApp, 'Medium integrity must be ensured before starting the app')
})

test('start.ps1 reinstalls Electron when path.txt or dist version is incomplete', () => {
  const start = script.indexOf("$electronDist = Join-Path $appDir 'node_modules/electron/dist'")
  const end = script.indexOf('Ensure-MediumIntegrity $electronDist')
  assert.notEqual(start, -1, 'start.ps1 does not locate electron dist')
  assert.notEqual(end, -1, 'start.ps1 does not ensure Medium integrity on electron dist')
  const block = script.slice(start, end)
  assert.match(block, /\$electronPathTxt\s*=\s*Join-Path\s+\$appDir\s+'node_modules\/electron\/path\.txt'/)
  assert.match(block, /\$electronVersionFile\s*=\s*Join-Path\s+\$electronDist\s+'version'/)
  assert.match(block, /\$electronPkg\s*=\s*Join-Path\s+\$appDir\s+'node_modules\/electron\/package\.json'/)
  assert.match(block, /Test-Path\s+-LiteralPath\s+\$electronPathTxt/)
  assert.match(block, /Test-Path\s+-LiteralPath\s+\$electronVersionFile/)
  assert.match(block, /ConvertFrom-Json\)\.version/)
  assert.match(block, /Get-Content\s+-LiteralPath\s+\$electronVersionFile\s+-Raw/)
  assert.match(block, /\$have\s+-eq\s+\$wanted/)
  const removeDist = block.indexOf('Remove-Item -LiteralPath $electronDist')
  const removePathTxt = block.indexOf('Remove-Item -LiteralPath $electronPathTxt')
  const installJs = block.indexOf("node_modules/electron/install.js")
  assert.notEqual(removeDist, -1, 'start.ps1 does not remove incomplete electron dist')
  assert.notEqual(removePathTxt, -1, 'start.ps1 does not remove incomplete path.txt')
  assert.notEqual(installJs, -1, 'start.ps1 does not run electron install.js')
  assert.ok(removeDist < installJs, 'incomplete electron dist must be removed before install.js')
  assert.ok(removePathTxt < installJs, 'incomplete path.txt must be removed before install.js')
})
