#!/usr/bin/env pwsh
# One command from a clean terminal (PowerShell 7, Windows/macOS/Linux):
#   backend API  -> http://127.0.0.1:8000   (FastAPI, local only)
#   frontend     -> http://127.0.0.1:5173/home-v3.html   (Vite, proxies /api to the backend)
# Ctrl+C stops both.
$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot

$venvPython = if ($IsWindows) { 'backend/.venv/Scripts/python.exe' } else { 'backend/.venv/bin/python' }
if (Get-Command uv -ErrorAction SilentlyContinue) {
  uv sync --locked --project backend
  $api = @{ FilePath = 'uv'; ArgumentList = @('run', '--project', '.', 'python', '-m', 'app.api') }
} elseif (Test-Path $venvPython) {
  $api = @{ FilePath = (Resolve-Path $venvPython).Path; ArgumentList = @('-m', 'app.api') }
} else {
  throw 'Backend environment not found: install uv (https://docs.astral.sh/uv/) or create backend/.venv'
}
if (-not (Test-Path 'frontend/node_modules')) { npm ci --prefix frontend }

if (-not $env:QOIMA_AUTH_SECRET -and -not $env:QOIMA_AUTH_DISABLED) {
  $env:QOIMA_AUTH_DISABLED = '1'
}

$backend = Start-Process @api -WorkingDirectory backend -NoNewWindow -PassThru
try {
  # Pages call /api on load: start Vite only once the API answers (60 s budget covers a first uv sync).
  $deadline = (Get-Date).AddSeconds(60)
  while ($true) {
    try { Invoke-WebRequest 'http://127.0.0.1:8000/health/ready' -TimeoutSec 2 | Out-Null; break } catch {}
    if ($backend.HasExited -or (Get-Date) -gt $deadline) { throw 'Backend API did not start on 127.0.0.1:8000' }
    Start-Sleep -Milliseconds 300
  }
  npm run dev --prefix frontend
} finally {
  if (-not $backend.HasExited) {
    if ($IsWindows) { taskkill /PID $backend.Id /T /F | Out-Null } else { Stop-Process -Id $backend.Id }
  }
}
