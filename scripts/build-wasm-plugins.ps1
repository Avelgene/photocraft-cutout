$ErrorActionPreference = 'Stop'

$Root = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
$OutDir = Join-Path $Root "src-tauri\photocraft-plugins"
$Manifest = Join-Path $Root "photocraft-plugins\Cargo.toml"

cargo build --manifest-path $Manifest --release --target wasm32-unknown-unknown -p cutout-mask -p cutout-layer -p cutout-editor
if ($LASTEXITCODE -ne 0) { throw "Failed to build PhotoCraft WASM plugins." }

New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
$TargetDir = Join-Path $Root "photocraft-plugins\target\wasm32-unknown-unknown\release"
Copy-Item (Join-Path $TargetDir "cutout_mask.wasm") (Join-Path $OutDir "cutout-mask.wasm") -Force
Copy-Item (Join-Path $TargetDir "cutout_layer.wasm") (Join-Path $OutDir "cutout-layer.wasm") -Force
Copy-Item (Join-Path $TargetDir "cutout_editor.wasm") (Join-Path $OutDir "cutout-editor.wasm") -Force

Get-ChildItem "$OutDir\*.wasm" | Format-Table Name, Length
