# PhotoCraft Cutout

Offline, model-agnostic AI background remover and companion plugin for [PhotoCraft](https://github.com/storytold/photocraft), forked from [gserect-gif/cutout-app](https://github.com/gserect-gif/cutout-app) (MIT).

Runs **BiRefNet Full (`Best+`)**, **BiRefNet Lite (`Best`)**, **IS-Net (`Balanced`)**, **U²-Net (`Fast`)**, **LaMa Object Eraser**, and **any custom `.onnx` background-removal model** locally on Windows (DirectML GPU + CPU fallback), macOS (Apple Silicon), and Linux — with no account, no cloud uploads, and no resolution limits.

> **Important:** The PhotoCraft `.wasm` menu plug-ins (`cutout-mask.wasm`, `cutout-layer.wasm`, `cutout-editor.wasm`) **require this build of PhotoCraft Cutout** ([`Avelgene/photocraft-cutout`](https://github.com/Avelgene/photocraft-cutout)) running in the background or system tray. They do not work standalone or with upstream Cutout, because the local PhotoCraft control bridge and menu-trigger watcher are specific to this build.

---

## Setup & How to Use with PhotoCraft

1. **Download & open PhotoCraft Cutout**
   Download the latest Windows installer (`PhotoCraft-Cutout_*_x64-setup.exe` Full or `PhotoCraft-Cutout_*_x64-lite-setup.exe` Lite) or portable ZIP from [**Releases**](https://github.com/Avelgene/photocraft-cutout/releases), then open **PhotoCraft Cutout**.
2. **Select your `photocraft.exe`**
   Click the **PhotoCraft** status pill in the top-right (or the gear icon → **Settings › PhotoCraft**), click **Choose `photocraft.exe`…**, and select your `photocraft.exe` executable.
   *(Standard PhotoCraft install folders are auto-detected, and you can change the path anytime.)*
3. **Launch PhotoCraft from the app**
   Click **Launch PhotoCraft** — PhotoCraft Cutout starts `photocraft.exe` with the local loopback control bridge enabled (`127.0.0.1`) and pairs automatically using HMAC-SHA256 challenge authentication.
4. **Install, update, or reinstall the menu plug-ins from the app**
   Still under **Settings › PhotoCraft**, PhotoCraft Cutout automatically detects whether the `.wasm` menu plug-ins are **Not installed**, **Update available**, or **Installed** (checking both PhotoCraft's Plug-ins folders on disk and the live connected PhotoCraft session) and offers **Install Menu Plug-ins (`.wasm`)**, **Update Menu Plug-ins**, or **Reinstall Menu Plug-ins**.
   - While PhotoCraft is connected, all three plug-ins are registered **live** into PhotoCraft's **Filter › Plug-ins** menu (and auto-registered on future launches when **Auto-register menu plug-ins** is enabled).
   - Alternatively, click **Save to folder…** to write `cutout-mask.wasm`, `cutout-layer.wasm`, and `cutout-editor.wasm` to any custom folder (remembered automatically for future updates) and point PhotoCraft's **Edit › Preferences › Plug-ins › Additional Plug-ins Folder** to it.
5. **Choose any model & run directly in PhotoCraft**
   Pick your active AI model in PhotoCraft Cutout's model dropdown (**Best+ / BiRefNet Full**, **Best**, **Balanced**, **Fast**, or any custom `.onnx` model added under **Settings › Models**). Then open **Filter › Plug-ins** in PhotoCraft and click:
   - **Cutout: Mask** — 1-click removes the background on the active layer using your active PhotoCraft Cutout model and applies a **non-destructive Layer Mask**.
   - **Cutout: Cutout Layer** — 1-click creates a **new transparent cutout layer** directly above the active layer.
   - **Cutout: Open in Editor** — pulls the active layer into PhotoCraft Cutout's editor so you can switch models, paint with the **touch-up brush**, refine **edge softness / shrink-grow / defringe**, or use the **Object Eraser**, then click **Apply as Mask** or **Apply as Cutout**.

> **Tip:** Closing PhotoCraft Cutout minimizes it to the Windows system tray by default (configurable in **Settings › PhotoCraft**) so PhotoCraft's **Filter › Plug-ins › Cutout: …** items stay ready in one click.

---

## Features

- **PhotoCraft Companion & Menu Plug-ins:** 1-click **Layer Mask**, **Cutout Layer**, and **Open in Editor** actions inside PhotoCraft (`Filter › Plug-ins`), plus **Pull Active Layer**, **Quick Mask**, and **Quick Cutout** buttons on the home screen.
- **Model-Agnostic AI Engine:** Built-in BiRefNet Full (`Best+`), BiRefNet Lite (`Best`), IS-Net (`Balanced`), U²-Net (`Fast`), plus custom `.onnx` background-removal models imported in **Settings › Models**.
- **Object Eraser (LaMa):** Paint over unwanted objects in a photo and click **Erase it** to remove them locally before cutting out or saving.
- **Refine Cutout (AI Re-evaluate + Ghost Manual Brush):** Highlight missed parts (e.g. an arm or hair) directly on the **Original** image with **Keep (AI)** / **Drop (AI)** and click **Re-evaluate** — defaults to **Local AI** (high-res context crop + active model + edge-guided snapping, zero extra download) with an optional downloadable **AI Matte (ViTMatte, ~104 MB)** engine for tricky low-contrast edges. Manual **Brush + / Brush −** also displays a faint **Ghost** of the original image behind the cutout so you never paint blind.
- **Refinement & Compositing:** Before/after compare slider, edge softness, edge shrink/grow, color defringe (halo removal), drop shadow, sticker outline, brightness/contrast/saturation, flip/rotate, auto-crop, size presets, and reusable export presets with `{name}` / `{n}` filename templates.
- **Background Replacements:** Transparent, solid color (wheel, hex, eyedropper), two-color angled gradient, custom image, or blurred copy of the original photo.
- **Batch Mode & Contact Sheet:** Drop multiple files or a folder, inspect every cutout in a checkerboard/light/dark contact sheet, flag edges for refinement, and export all at once.
- **Hardware & Memory Controls:** Dedicated GPU acceleration via DirectML on Windows (and experimental WebGPU on Linux) under **Settings › Performance**, plus **Low-memory mode** and **Processing resolution** (`Full` / `Reduced`) for lower-RAM PCs.
- **Custom Themes:** Dark, Light, System, built-in themes, and a theme customizer with `.cutouttheme` import/export under **Settings › Appearance**.

---

## Models

| Name | Model | Speed | Best For |
| --- | --- | --- | --- |
| **Fast** | U²-Net-P (`u2netp.onnx`) | Quickest | Simple subjects & quick checks |
| **Balanced** | IS-Net (`isnet-general-use.onnx`) | Fast | Everyday default |
| **Best** | BiRefNet Lite (`model.onnx`) | Slower | Fine detail such as hair |
| **Best+** | BiRefNet Full FP16 (`model_fp16.onnx`) | Slowest | Sharpest cutouts & final exports |

Optional specialty models (downloadable on demand under **Settings › Models**):
- **Object Eraser (LaMa, `lama_fp32.onnx`)** — included in the Full Windows build and downloadable for Lite, macOS, and Linux.
- **AI Matting (ViTMatte-Small, `vitmatte_small.onnx`, ~104 MB)** — optional trimap matting engine for **Refine Cutout › AI Matte**.

### Adding Your Own `.onnx` Models

Open **Settings › Models**, click **Choose `.onnx` file…**, enter a name and description, pick the architecture style and square input size, and click **Add model**:

| Style | Typical Input Size | Examples |
| --- | --- | --- |
| **BiRefNet style** | `1024` | BiRefNet variants |
| **IS-Net style** | `1024` | `isnet-general-use`, `isnet-anime` |
| **U2-Net style** | `320` | `u2netp`, `u2net_human_seg`, `silueta` |

Imported models are copied into PhotoCraft Cutout's local data folder and appear in the model dropdown alongside the built-in models. Whenever you select a custom model, PhotoCraft's **Cutout: Mask** and **Cutout: Cutout Layer** menu plug-ins automatically use it too.

---

## Installation

### Windows (Recommended)
1. Download an installer from [**Releases**](https://github.com/Avelgene/photocraft-cutout/releases):
   - **Full installer:** `PhotoCraft-Cutout_x.y.z_x64-setup.exe` — bundles all 4 background-removal models + LaMa Object Eraser for immediate offline use.
   - **Lite installer:** `PhotoCraft-Cutout_x.y.z_x64-lite-setup.exe` — small download bundling `Fast`; download `Balanced`, `Best`, `Best+`, or the Object Eraser anytime under **Settings › Models** (SHA-256 verified).
2. Or download a **portable ZIP** (`PhotoCraft-Cutout_x.y.z_x64_portable.zip` or `portable-lite.zip`), unzip anywhere, and run `PhotoCraft-Cutout.exe`. *(Requires Microsoft WebView2, preinstalled on Windows 11 and most Windows 10 PCs.)*

> **Note (unsigned builds):** Release binaries are not code-signed, so Windows SmartScreen may display a *"Windows protected your PC"* warning on first launch. You can also build from source below if your security policy requires locally built binaries.

### macOS (Apple Silicon)
Download the `.dmg` from Releases, open it, and drag **PhotoCraft Cutout** to **Applications**. *(Intel Macs are not supported by the prebuilt ONNX Runtime binary. Because macOS builds are not Apple-notarized, Gatekeeper may display a security warning on launch.)*

### Linux (`x86_64`)
- **Debian / Ubuntu (24.04+):** `sudo apt install ./PhotoCraft-Cutout_x.y.z_amd64.deb`
- **AppImage:** `chmod +x PhotoCraft-Cutout_*.AppImage && ./PhotoCraft-Cutout_*.AppImage`

---

## System Requirements & Privacy

- **OS:** Windows 10/11 (64-bit), macOS (Apple Silicon), or Linux `x86_64` (Ubuntu 24.04+ or equivalent).
- **CPU:** 64-bit processor with **AVX2** support (most PCs from ~2013–2015 onward).
- **RAM:** 8 GB+ recommended (`Best+` / BiRefNet Full uses several GB while running; enable **Low-memory mode** under **Settings › Performance** on lower-RAM systems).
- **GPU:** Optional — **Auto** under **Settings › Performance** uses a dedicated GPU (DirectML on Windows) and falls back to CPU automatically if needed.
- **100% Offline Processing:** Images never leave your machine. PhotoCraft Cutout only accesses the internet when you explicitly click **Download** under **Settings › Models** (Lite builds) or **Check for updates** under **Settings › Appearance**.
- **Troubleshooting:** Startup and performance logs are written to `%TEMP%\cutout-perf.log`. Attach it when opening an issue on [GitHub Issues](https://github.com/Avelgene/photocraft-cutout/issues).

---

## Build from Source & Releases

Requires **Node.js (LTS)**, **Rust** (with `rustup target add wasm32-unknown-unknown`), and on Windows the **Microsoft C++ Build Tools** (*Desktop development with C++*).

1. Place the ONNX models in `models/` (gitignored):
   - `model.onnx` — [BiRefNet Lite](https://huggingface.co/onnx-community/BiRefNet_lite-ONNX/resolve/main/onnx/model.onnx)
   - `model_fp16.onnx` — [BiRefNet Full FP16](https://huggingface.co/onnx-community/BiRefNet-ONNX/resolve/main/onnx/model_fp16.onnx)
   - `isnet-general-use.onnx` — [IS-Net](https://github.com/danielgatis/rembg/releases/download/v0.0.0/isnet-general-use.onnx)
   - `u2netp.onnx` — [U²-Net-P](https://github.com/danielgatis/rembg/releases/download/v0.0.0/u2netp.onnx)
   - `lama_fp32.onnx` *(optional, Object Eraser)* — [LaMa](https://huggingface.co/Carve/LaMa-ONNX/resolve/main/lama_fp32.onnx)
2. Build the PhotoCraft `.wasm` menu plug-ins and app:
   ```bash
   npm install
   bash scripts/build-wasm-plugins.sh   # or .\scripts\build-wasm-plugins.ps1 on Windows
   npm run tauri build
   ```
   On Windows you can also run `.\setup-and-build.ps1` to download the models, build the `.wasm` plug-ins, and build the NSIS installer automatically.

### Automated GitHub Actions Releases
[`.github/workflows/build.yml`](.github/workflows/build.yml) builds and attaches all release assets automatically when you push a `v*` tag or trigger **Actions › Build installers › Run workflow**:
- Windows NSIS installers (`Full` + `Lite` `.exe`) & portable ZIPs (`Full` + `Lite`)
- PhotoCraft ABI v1 `.wasm` menu trigger plug-ins (`cutout-mask.wasm`, `cutout-layer.wasm`, `cutout-editor.wasm` + ZIP)
- On-demand Lite model assets + SHA-256 `models-manifest.json`
- macOS Apple Silicon `.dmg` and Linux `.deb` / `.AppImage`

---

## License & Credits

- **License:** MIT — see [`LICENSE`](LICENSE). Third-party model and library licenses are documented in [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md).
- **Upstream Cutout:** Forked from [gserect-gif/cutout-app](https://github.com/gserect-gif/cutout-app).
- **PhotoCraft:** Companion integration built for [storytold/photocraft](https://github.com/storytold/photocraft).
- **Issues & Feedback:** Please open issues for this PhotoCraft integration at [Avelgene/photocraft-cutout/issues](https://github.com/Avelgene/photocraft-cutout/issues).
