#Requires -Version 5.1
# Forwards old usage to scripts/start.mjs. Plain (not an advanced) script: an advanced script
# evaluates parameter defaults in the caller's scope, where $PSScriptRoot is empty.
# Unbound tokens (--help, unknown switches) stay in $args only because this script is plain.
param(
    [string]$DataRoot = '',
    [switch]$PrepareOnly,
    [switch]$Dev
)

$arguments = @()
if ($DataRoot) { $arguments += @('--data-root', $DataRoot) }
if ($PrepareOnly) { $arguments += '--prepare-only' }
if ($Dev) { $arguments += '--dev' }
# A missing command does not set $LASTEXITCODE (that exit code is cmd.exe only), so exit 0 would mean success.
if (-not (Get-Command node -ErrorAction SilentlyContinue)) { Write-Error 'Node.js (node) was not found on PATH.'; exit 1 }
& node (Join-Path $PSScriptRoot 'scripts/start.mjs') @arguments @args
exit $LASTEXITCODE
