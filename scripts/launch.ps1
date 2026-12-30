param([switch]$NoBrowser)
$ErrorActionPreference = 'Stop'
$env:PYTHONDONTWRITEBYTECODE = '1'
$projectRoot = Split-Path -Parent $PSScriptRoot
Set-Location -LiteralPath $projectRoot
$runtimePython = Join-Path $projectRoot '.runtime\Scripts\python.exe'
if (-not (Test-Path -LiteralPath $runtimePython)) {
    $candidates = @(
        (Join-Path $env:USERPROFILE '.cache\codex-runtimes\codex-primary-runtime\dependencies\python\python.exe'),
        (Join-Path $env:USERPROFILE '.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\python\python.exe'),
        'py', 'python'
    )
    $found = $null
    foreach ($candidate in $candidates) {
        if (Get-Command $candidate -ErrorAction SilentlyContinue) {
            & $candidate -c 'import sys; sys.exit(0 if sys.version_info >= (3, 11) else 1)' 2>$null
            if ($LASTEXITCODE -eq 0) { $found = $candidate; break }
        }
    }
    if (-not $found) { throw 'Please install Python 3.11+ first, or open the HTML for offline tools.' }
    & $found -m venv (Join-Path $projectRoot '.runtime')
    if ($LASTEXITCODE -ne 0) { throw 'Failed to create the Python runtime.' }
}
& $runtimePython -c "import importlib.util,sys; sys.exit(0 if all(importlib.util.find_spec(m) for m in ('rembg','onnxruntime','PIL','numpy','cv2')) else 1)"
if ($LASTEXITCODE -ne 0) {
    Write-Host 'Installing local AI engine for the first run. Internet connection required...'
    & $runtimePython -m pip install -r (Join-Path $projectRoot 'requirements.txt')
    if ($LASTEXITCODE -ne 0) { throw 'AI engine installation failed. Check the network and launch again.' }
}
try {
    $existingService = Invoke-RestMethod -Uri 'http://127.0.0.1:8765/api/status' -TimeoutSec 2
    if ($existingService.app -eq 'image-toolbox' -and $existingService.version -eq 2) {
        if (-not $NoBrowser) { Start-Process 'http://127.0.0.1:8765/' }
        return
    }
} catch { }
if ($NoBrowser) {
    & $runtimePython (Join-Path $projectRoot 'backend\server.py') --no-browser
} else {
    & $runtimePython (Join-Path $projectRoot 'backend\server.py')
}
