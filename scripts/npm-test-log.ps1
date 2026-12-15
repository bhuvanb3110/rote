# Runs `npm test` (or -Script <name>) once with its full output (stdout + stderr, raw bytes, unfiltered) in -Log, then
# appends "exit=<code> wall_seconds=<s>". cmd.exe does the redirection so the log is the exact UTF-8
# that vitest wrote (PowerShell 5.1's own redirection re-encodes it as UTF-16).
#
# Usage: powershell -File scripts/npm-test-log.ps1 -Log evidence/runs/npm-test-log/<name>.txt   (git-ignored: D93)
#        powershell -File scripts/npm-test-log.ps1 -Log <file> -Script test:fast   (any npm script; default "test")
param([Parameter(Mandatory = $true)][string]$Log, [string]$Script = "test")
if ($Script -notmatch '^[A-Za-z0-9:_-]+$') { throw "-Script must be an npm script name, got '$Script'" }
if (-not [IO.Path]::IsPathRooted($Log)) { $Log = Join-Path (Get-Location).Path $Log }
$dir = Split-Path -Parent $Log
if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Force $dir | Out-Null }
$sw = [Diagnostics.Stopwatch]::StartNew()
cmd /c "npm run $Script > `"$Log`" 2>&1"
$code = $LASTEXITCODE
$sw.Stop()
$line = "exit=$code wall_seconds=$([math]::Round($sw.Elapsed.TotalSeconds, 1))"
[IO.File]::AppendAllText($Log, "$line`r`n", (New-Object Text.UTF8Encoding($false)))
$line
