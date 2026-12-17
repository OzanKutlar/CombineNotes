# Opens CombineNotes in completely offline desktop mode on Windows.
param(
    [string]$VaultPath = "",
    [switch]$VerboseLog
)

$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $PSScriptRoot
Set-Location $Root

$Python = Join-Path $Root ".venv\Scripts\python.exe"
if (-not (Test-Path $Python)) {
    $Python = "python"
}

$ArgList = @("main.py")
if ($VaultPath) { $ArgList += $VaultPath }
if ($VerboseLog) { $ArgList += "-v" }

& $Python @ArgList
