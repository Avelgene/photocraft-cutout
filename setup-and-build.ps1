# Run this from the PhotoCraft Cutout repository root in PowerShell.
# It downloads the required ONNX models (if missing), builds the PhotoCraft
# .wasm menu plug-ins, and builds the Windows NSIS installer.

$ErrorActionPreference = "Stop"

$modelDir = "models"
New-Item -ItemType Directory -Force -Path $modelDir | Out-Null

$models = @(
    @{ file = "u2netp.onnx";            url = "https://github.com/danielgatis/rembg/releases/download/v0.0.0/u2netp.onnx" },
    @{ file = "isnet-general-use.onnx"; url = "https://github.com/danielgatis/rembg/releases/download/v0.0.0/isnet-general-use.onnx" },
    @{ file = "model.onnx";             url = "https://huggingface.co/onnx-community/BiRefNet_lite-ONNX/resolve/main/onnx/model.onnx" },
    @{ file = "model_fp16.onnx";        url = "https://huggingface.co/onnx-community/BiRefNet-ONNX/resolve/main/onnx/model_fp16.onnx" }
)

foreach ($m in $models) {
    $dest = Join-Path $modelDir $m.file
    if (-not (Test-Path $dest)) {
        Write-Host "Downloading $($m.file)..." -ForegroundColor Cyan
        Invoke-WebRequest -Uri $m.url -OutFile $dest
    } else {
        Write-Host "$($m.file) already present, skipping." -ForegroundColor DarkGray
    }
}

Write-Host "Installing frontend dependencies..." -ForegroundColor Cyan
npm install

Write-Host "Building PhotoCraft WASM menu trigger plug-ins..." -ForegroundColor Cyan
& "$PSScriptRoot\scripts\build-wasm-plugins.ps1"

Write-Host "Building PhotoCraft Cutout Windows installer (first Rust build may take 5-15 minutes)..." -ForegroundColor Cyan
npm run tauri build -- --bundles nsis

Write-Host ""
Write-Host "Done. Installer written to:" -ForegroundColor Green
Write-Host "  src-tauri\target\release\bundle\nsis\*-setup.exe"
