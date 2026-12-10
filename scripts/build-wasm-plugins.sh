#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
OUT_DIR="$ROOT/src-tauri/photocraft-plugins"

cargo build \
  --manifest-path "$ROOT/photocraft-plugins/Cargo.toml" \
  --release \
  --target wasm32-unknown-unknown \
  -p cutout-mask \
  -p cutout-layer \
  -p cutout-editor

mkdir -p "$OUT_DIR"
TARGET_DIR="$ROOT/photocraft-plugins/target/wasm32-unknown-unknown/release"
cp "$TARGET_DIR/cutout_mask.wasm" "$OUT_DIR/cutout-mask.wasm"
cp "$TARGET_DIR/cutout_layer.wasm" "$OUT_DIR/cutout-layer.wasm"
cp "$TARGET_DIR/cutout_editor.wasm" "$OUT_DIR/cutout-editor.wasm"

ls -lh "$OUT_DIR"/*.wasm
