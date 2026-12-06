$ErrorActionPreference = 'Stop'
Set-Location (Join-Path $PSScriptRoot '..')
function Invoke-Checked([string]$Program, [string[]]$Arguments) {
    & $Program @Arguments
    if ($LASTEXITCODE -ne 0) { throw "$Program failed with exit code $LASTEXITCODE" }
}
if ($env:CARGO_TARGET_DIR) {
    $env:CARGO_TARGET_DIR = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($env:CARGO_TARGET_DIR)
}
Invoke-Checked npm.cmd @('ci')
Invoke-Checked npm.cmd @('run', 'check')
Invoke-Checked cargo @('clippy', '-p', 'jotmori', '--all-targets', '--locked', '--', '-D', 'warnings')
Invoke-Checked cargo @('test', '-p', 'jotmori', '--lib', '--locked', '--target', 'x86_64-pc-windows-msvc')
Invoke-Checked npm.cmd @('run', 'tauri', '--', 'build', '--target', 'x86_64-pc-windows-msvc', '--bundles', 'nsis', '--', '--locked')
Invoke-Checked node @('scripts/collect-installer.mjs')
