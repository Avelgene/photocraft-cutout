# PhotoCraft Cutout

Offline, model-agnostic AI background remover and companion plugin for [PhotoCraft](https://github.com/storytold/photocraft), forked from [gserect-gif/cutout-app](https://github.com/gserect-gif/cutout-app) (MIT).

Runs **BiRefNet Full (`Best+`)**, **BiRefNet Lite (`Best`)**, **IS-Net (`Balanced`)**, **U²-Net (`Fast`)**, **LaMa Object Eraser**, optional **ViTMatte AI Matting**, and **any custom `.onnx` background-removal model** locally on Windows (DirectML GPU + CPU fallback), macOS (Apple Silicon), and Linux — with no account, no cloud uploads, and no resolution limits.

> **Important:** The PhotoCraft `.wasm` menu plug-ins (`cutout-mask.wasm`, `cutout-layer.wasm`, `cutout-editor.wasm`) **require this build of PhotoCraft Cutout** ([`Avelgene/photocraft-cutout`](https://github.com/Avelgene/photocraft-cutout)) running in the background or system tray. They do not work standalone or with upstream Cutout.

---

## What's Different from Upstream

Built on [gserect-gif/cutout-app](https://github.com/gserect-gif/cutout-app), **PhotoCraft Cutout** adds:

- **Direct PhotoCraft Integration:** Connects to PhotoCraft and registers **Cutout: Mask**, **Cutout: Cutout Layer**, and **Cutout: Open in Editor** under **Filter › Plug-ins** — using whichever built-in or custom `.onnx` model is active — with automatic status detection and 1-click install, update, or reinstall.
- **Refine Cutout (AI Re-evaluate + Ghost Brush):** Highlight missed regions directly on the **Original** image (**Keep (AI)** / **Drop (AI)**) and click **Re-evaluate** using **Local AI** (default) or optional **AI Matte (ViTMatte)**, plus a toggleable **Ghost** original overlay behind manual brushes so you never paint blind.
- **Truly Portable (No Installer):** Ships only as self-contained portable downloads and stores all settings, downloaded models, custom models, themes, WebView profile, window state, cache, and logs inside a local `data/` folder next to the app.
- **System Tray & Tabbed Settings:** Minimizes to the tray so PhotoCraft plug-ins stay ready in one click, paired with a clean 4-tab Settings window (**PhotoCraft**, **Models**, **Performance**, **Appearance**).

---

## Download & Run (Portable)

Grab the latest portable release from [**Releases**](https://github.com/Avelgene/photocraft-cutout/releases) — no installer required:

- **Windows (Recommended):**
  - **Portable Full** (`PhotoCraft-Cutout_x.y.z_x64_portable.zip`) — bundles all 4 background-removal models + LaMa Object Eraser for immediate offline use.
  - **Portable Lite** (`PhotoCraft-Cutout_x.y.z_x64_portable-lite.zip`) — smaller download bundling `Fast`; download `Balanced`, `Best`, `Best+`, or **Object Eraser** anytime under **Settings › Models** (SHA-256 verified).
  - Unzip anywhere and run `PhotoCraft-Cutout.exe`. *(Requires Microsoft WebView2, preinstalled on Windows 11 and most Windows 10 PCs.)*
- **macOS (Apple Silicon):** Unzip `PhotoCraft-Cutout_x.y.z_aarch64_macos-portable.zip` and run **PhotoCraft Cutout.app**. *(Intel Macs are not supported.)*
- **Linux (`x86_64`):** Download the portable `.AppImage`, make it executable (`chmod +x PhotoCraft-Cutout_*.AppImage`), and run it.

All app data (settings, downloaded models, custom `.onnx` models, themes, cache, and logs) is kept inside a `data/` subfolder right next to the app — moving or deleting the folder leaves nothing behind.

> **Note:** Release binaries are not code-signed or Apple-notarized, so Windows SmartScreen or macOS Gatekeeper may display a security warning on launch.

---

## Setup & Using with PhotoCraft

1. **Select your `photocraft.exe`**
   Open **PhotoCraft Cutout**, click the **PhotoCraft** status pill in the top-right (or gear icon → **Settings › PhotoCraft**), click **Choose `photocraft.exe`…**, and select your `photocraft.exe`. *(Standard install locations are auto-detected, and you can change the path anytime.)*
2. **Launch PhotoCraft from the app**
   Click **Launch PhotoCraft** — PhotoCraft Cutout starts `photocraft.exe` with the local control bridge enabled and connects automatically.
3. **Install, update, or reinstall the menu plug-ins**
   Under **Settings › PhotoCraft**, the app checks whether the `.wasm` menu plug-ins are **Not installed**, **Update available**, or **Installed**, and offers **Install Menu Plug-ins (`.wasm`)**, **Update Menu Plug-ins**, or **Reinstall Menu Plug-ins**.
   - While connected, the plug-ins register live into PhotoCraft's **Filter › Plug-ins** menu (and auto-register on future launches when **Auto-register menu plug-ins** is enabled).
   - You can also click **Save to folder…** to place the `.wasm` files in a custom folder and point PhotoCraft's **Edit › Preferences › Plug-ins › Additional Plug-ins Folder** to it.
4. **Pick a model & run in PhotoCraft**
   Choose your active model in PhotoCraft Cutout (**Best+ / BiRefNet Full**, **Best**, **Balanced**, **Fast**, or any custom `.onnx` model), then open **Filter › Plug-ins** in PhotoCraft:
   - **Cutout: Mask** — removes the background on the active layer and applies a **non-destructive Layer Mask**.
   - **Cutout: Cutout Layer** — creates a **new transparent cutout layer** above the active layer.
   - **Cutout: Open in Editor** — sends the active layer to PhotoCraft Cutout so you can switch models, use **Refine Cutout** (AI Re-evaluate or manual brush), adjust **edge softness / shrink-grow / defringe**, or use the **Object Eraser**, then click **Apply as Mask** or **Apply as Cutout**.

> **Tip:** Closing PhotoCraft Cutout minimizes it to the system tray by default (configurable in **Settings › PhotoCraft**) so PhotoCraft's menu plug-ins stay ready in one click.

---

## Features

- **PhotoCraft Menu Plug-ins:** 1-click **Layer Mask**, **Cutout Layer**, and **Open in Editor** actions inside PhotoCraft (`Filter › Plug-ins`), plus **Pull Active Layer**, **Quick Mask**, and **Quick Cutout** right from the home screen.
- **Model-Agnostic AI Engine:** Built-in BiRefNet Full (`Best+`), BiRefNet Lite (`Best`), IS-Net (`Balanced`), and U²-Net (`Fast`), plus custom `.onnx` models imported under **Settings › Models**.
- **Refine Cutout (AI Re-evaluate + Ghost Manual Brush):** Highlight missed details (such as an arm or hair) directly on the **Original** image with **Keep (AI)** / **Drop (AI)** and click **Re-evaluate**. Defaults to **Local AI** (high-resolution crop re-evaluation + edge-guided snapping, no extra download), with an optional downloadable **AI Matte (ViTMatte, ~104 MB)** engine for tough low-contrast edges. Manual **Brush + / Brush −** includes a toggleable **Ghost** overlay of the original image so you never paint blind.
- **Object Eraser (LaMa):** Paint over unwanted objects and click **Erase it** to remove them locally before cutting out or saving.
- **Edge & Compositing Tools:** Before/after compare slider, edge softness, shrink/grow, color defringe (halo removal), drop shadow, sticker outline, color adjustments, flip/rotate, auto-crop, size presets, and reusable export presets with `{name}` / `{n}` filename templates.
- **Backgrounds & Batch Mode:** Replace backgrounds with transparent, solid color, angled gradient, custom image, or blurred original; drop multiple files or folders to review in a contact sheet, flag edges for refinement, and export in batch.
- **Performance & Themes:** Optional DirectML GPU acceleration (Windows) / experimental WebGPU (Linux), **Low-memory mode**, **Processing resolution** controls, and customizable Light/Dark/custom `.cutouttheme` themes.

---

## Models

| Name | Model | Speed | Best For |
| --- | --- | --- | --- |
| **Fast** | U²-Net-P (`u2netp.onnx`) | Quickest | Simple subjects & quick checks |
| **Balanced** | IS-Net (`isnet-general-use.onnx`) | Fast | Everyday default |
| **Best** | BiRefNet Lite (`model.onnx`) | Slower | Fine detail such as hair |
| **Best+** | BiRefNet Full FP16 (`model_fp16.onnx`) | Slowest | Sharpest cutouts & final exports |

Optional specialty models (downloadable into `data/models/` under **Settings › Models**):
- **Object Eraser (LaMa)** — included in the Windows Portable Full ZIP; downloadable for Portable Lite, macOS, and Linux.
- **AI Matting (ViTMatte-Small, ~104 MB)** — optional trimap matting engine for **Refine Cutout › AI Matte**.

### Adding Custom `.onnx` Models

Open **Settings › Models**, click **Choose `.onnx` file…**, set a name and description, choose the architecture style and input size, and click **Add model**:

| Style | Typical Input Size | Examples |
| --- | --- | --- |
| **BiRefNet style** | `1024` | BiRefNet variants |
| **IS-Net style** | `1024` | `isnet-general-use`, `isnet-anime` |
| **U2-Net style** | `320` | `u2netp`, `u2net_human_seg`, `silueta` |

Custom models are copied into `data/custom-models/`, appear in the main model dropdown, and are automatically used by PhotoCraft's **Cutout: Mask** and **Cutout: Cutout Layer** plug-ins whenever selected.

---

## System Requirements & Privacy

- **OS:** Windows 10/11 (64-bit), macOS (Apple Silicon), or Linux `x86_64` (Ubuntu 24.04+ or equivalent).
- **CPU:** 64-bit processor with **AVX2** support.
- **RAM:** 8 GB+ recommended (`Best+` / BiRefNet Full uses several GB while running; enable **Low-memory mode** under **Settings › Performance** on lower-RAM systems).
- **GPU:** Optional — **Auto** under **Settings › Performance** uses a dedicated GPU when available and falls back to CPU automatically.
- **100% Offline Processing:** Images never leave your machine. Network access only occurs when you click **Download** under **Settings › Models** or **Check for updates** under **Settings › Appearance**.
- **Troubleshooting:** Logs are written to `data/cutout-perf.log` inside the portable folder. Attach it when reporting an issue on [GitHub Issues](https://github.com/Avelgene/photocraft-cutout/issues).

---

## License & Credits

- **License:** MIT — see [`LICENSE`](LICENSE). Third-party model and library licenses are listed in [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md).
- **Upstream Cutout:** Forked from [gserect-gif/cutout-app](https://github.com/gserect-gif/cutout-app).
- **PhotoCraft:** Companion integration for [storytold/photocraft](https://github.com/storytold/photocraft).
- **Issues & Feedback:** Report issues for this PhotoCraft integration at [Avelgene/photocraft-cutout/issues](https://github.com/Avelgene/photocraft-cutout/issues).
