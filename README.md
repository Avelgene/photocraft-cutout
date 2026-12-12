# PhotoCraft Cutout

A portable, offline AI background remover for Windows, macOS (Apple Silicon), and Linux, forked from [gserect-gif/cutout-app](https://github.com/gserect-gif/cutout-app) (MIT) for my own workflow needs. Runs standalone or alongside [PhotoCraft](https://github.com/storytold/photocraft) with guided in-app plug-in setup and local built-in or custom `.onnx` models.

> [!IMPORTANT]
> The optional PhotoCraft menu plug-ins require this build ([`Avelgene/photocraft-cutout`](https://github.com/Avelgene/photocraft-cutout)) to be running. They do not work standalone or with upstream Cutout.

## What's different from upstream

- **Workspace & editing:** Now uses a single-image side-by-side workspace with scroll-to-zoom, middle-click drag pan, a hover Reset Zoom overlay, full-scope undo/redo (`Ctrl+Z` / `Ctrl+Y`), and a drag/paste replace prompt.
- **Refine Cutout:** Now lets you paint Keep on Original and Drop on Result (right-click for the opposite) to locally re-evaluate just that area using your active cutout model.
- **Object Eraser:** Now works before or after Remove Background, preserving your cutout alpha inside the subject while locally re-cutting edge strokes.
- **Style & presets:** Now groups backgrounds, edge adjustments, directional Outer/Inner shadows (with a 45-degree snapping compass dial), outlines, color grading, and saved presets in a docked **Style** panel with live preview and a single preset button in the Edit bar.
- **Settings:** Now organizes saving options (PNG/JPG/WebP, auto-crop, naming), themes, PhotoCraft integration, models, and hardware into four stationary tabs (`General`, `PhotoCraft`, `System`, `About`).
- **Optional PhotoCraft plug-ins:** Now adds Mask, Cutout Layer, and Open in Editor to PhotoCraft's Filter › Plug-ins menu, with guided first-launch setup, direct apply-back, and one-click uninstall.
- **Portable-only:** Now runs without an installer and keeps all settings, models, WebView cache, and logs inside `data/` next to the app.

## Download and run

Grab a portable package from [Releases](https://github.com/Avelgene/photocraft-cutout/releases):

| Platform | Package | Included models | Status |
| --- | --- | --- | --- |
| Windows (`x64`, recommended) | `PhotoCraft-Cutout_*_x64_portable.zip` (Full) | All four cutout models and Object Eraser (LaMa). Extract and run `PhotoCraft-Cutout.exe`. Requires WebView2 (preinstalled on Windows 11 and most Windows 10 PCs). | Tested |
| Windows (`x64`) | `PhotoCraft-Cutout_*_x64_portable-lite.zip` (Lite) | Fast only; download other models in Settings › System (SHA-256 verified). Extract and run `PhotoCraft-Cutout.exe`. | Tested |
| macOS (Apple Silicon) | `PhotoCraft-Cutout_*_aarch64_macos-portable.zip` | All four cutout models (Object Eraser is an optional download). Extract and open `PhotoCraft Cutout.app`. Intel Macs are not supported. | Untested (please report issues) |
| Linux (`x86_64`) | `PhotoCraft.Cutout_*_amd64.AppImage` | All four cutout models (Object Eraser is an optional download). Run `chmod +x PhotoCraft.Cutout_*.AppImage` and launch it. | Untested (please report issues) |

All internal data (settings, models, custom `.onnx` files, themes, WebView cache, logs) stays inside `data/` next to the app. If the app folder is read-only, the app shows an error instead of writing to system temp folders.

> [!NOTE]
> Release binaries are not code-signed or Apple-notarized, so Windows SmartScreen or macOS Gatekeeper may show a security warning on first launch.

## Refine Cutout

When a cutout misses part of a subject or leaves background behind, Refine Cutout re-evaluates only the area you mark by running your active cutout model on a local crop around your strokes and snapping edges with an edge-guided filter:

1. Click **Refine Cutout** after removing the background.
2. Left-click **Original** (left, green) to Keep foreground, or **Result** (right, red) to Drop background. Right-click either pane for the opposite mode, middle-click drag (or `Space` + drag) to pan, and use `[` / `]` for brush size. Overlapping strokes use whichever you painted last.
3. Click **Re-evaluate** or press `Enter` to blend the updated region into the full-resolution cutout.
4. Use `Ctrl+Z` / `Ctrl+Y` (`Cmd+Z` / `Cmd+Y` on macOS) or the Edit bar undo/redo buttons to step through strokes and passes inside the tool, and `Esc` or `✕` to close.

## PhotoCraft plug-ins (optional)

PhotoCraft is not required. If you use [PhotoCraft](https://github.com/storytold/photocraft), three `.wasm` plug-ins add background removal to its Filter › Plug-ins menu using your active model in PhotoCraft Cutout.

### Guided setup

1. Open Quick setup on first launch (or Settings › PhotoCraft). Standard install folders are checked automatically, or click **Choose photocraft.exe…**.
2. Click **Install Plug-ins** (or **Update Plug-ins**). You can also use **Save to Folder…** for PhotoCraft's Additional Plug-ins Folder, or **Uninstall** to remove and unregister them.
3. Click **Launch PhotoCraft** to connect over the local HMAC-SHA256 loopback bridge, then use Filter › Plug-ins (or Pull Active Layer, Quick Mask, and Quick Cutout from the home screen):

| Menu action | What it does |
| --- | --- |
| Cutout: Mask | Removes the background on the active layer and applies a non-destructive layer mask. |
| Cutout: Cutout Layer | Adds a transparent cutout layer above the active layer. |
| Cutout: Open in Editor | Opens the active layer in PhotoCraft Cutout to switch models, refine edges, or erase objects before applying back as a Mask, Cutout, or Layer. |

Closing the window exits by default. Choose **Keep in Tray** in Quick setup or Settings › General to keep the menu plug-ins active in the background.

## Other editor tools

- **Object Eraser (LaMa):** Paint unwanted objects and click **Erase It** to fill them locally, either before Remove Background or afterward while keeping your cutout intact.
- **Style and presets:** Click the Style button in the Edit bar to pick a saved preset or open the docked Style panel for backgrounds, edge softness/shrink/defringe, directional Outer or Inner shadows with a 45-degree snapping compass dial, outlines, and brightness/contrast/saturation. Flip H, Flip V, and Undo/Redo sit beside it.
- **Saving:** Choose format (PNG, JPG, WebP), auto-crop margins, and `{name}` filename patterns in **Settings › General**, then click **Copy to Clipboard** or **Save PNG/JPG/WebP**.
- **Drag and paste:** Drop or paste an image anywhere. Replacing an open image prompts first unless "Replace open image on drag or paste" is enabled in **Settings › General**.
- **System and themes:** Switch models, manage downloads or custom `.onnx` files, and configure GPU acceleration (DirectML on Windows, experimental WebGPU on Linux), low-memory mode, and processing resolution in **Settings › System**. Dark, Light, System, and custom `.cutouttheme` themes live in **Settings › General**.

## Models

### Built-in cutout models

| Preset | Model | Speed | Best for |
| --- | --- | --- | --- |
| Fast | U²-Net-P (`u2netp.onnx`) | Quickest | Simple subjects and fast previews |
| Balanced | IS-Net (`isnet-general-use.onnx`) | Fast | General-purpose cutouts |
| Best | BiRefNet Lite (`model.onnx`) | Moderate | Hair, fur, and finer detail |
| Best+ | BiRefNet Full FP16 (`model_fp16.onnx`) | Slowest | Highest-precision exports |

### Optional downloads

Downloaded on demand from upstream Hugging Face or GitHub sources into `data/models/` with SHA-256 verification via Settings › System:

- **Object Eraser (LaMa):** Included in Windows Portable Full; optional download on Portable Lite, macOS, and Linux.

### Custom `.onnx` models

In Settings › System, click **Import .onnx…**, choose a file, enter a name and description, select the architecture and square input size, and click **Add Model**:

| Style | Typical input size | Examples |
| --- | --- | --- |
| BiRefNet style | `1024` | BiRefNet variants |
| IS-Net style | `1024` | `isnet-general-use`, `isnet-anime` |
| U2-Net style | `320` | `u2netp`, `u2net_human_seg`, `silueta` |

Imported models live in `data/custom-models/` and work in both the standalone editor and the PhotoCraft menu plug-ins.

## System requirements and privacy

- **OS:** Windows 10/11 (64-bit), macOS (Apple Silicon), or Linux `x86_64` (Ubuntu 24.04 or equivalent).
- **CPU:** 64-bit processor with AVX2.
- **RAM:** 8 GB minimum recommended. Best+ (BiRefNet Full) uses several GB; enable low-memory mode in Settings › System if needed.
- **GPU:** Optional. Auto in Settings › System uses a dedicated GPU when available and falls back to CPU.
- **Network access:** Images stay local. The app only goes online when you click Download in Settings › System or Check for Updates in Settings › About.
- **Logs:** Written to `data/cutout-perf.log`. Attach it when filing a bug on [GitHub Issues](https://github.com/Avelgene/photocraft-cutout/issues).

## License and credits

- **License:** MIT ([`LICENSE`](LICENSE)). Third-party notices and licenses are in [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md) and [`LICENSES/`](LICENSES/).
- **Upstream:** Forked from [gserect-gif/cutout-app](https://github.com/gserect-gif/cutout-app).
- **PhotoCraft:** Companion integration for [storytold/photocraft](https://github.com/storytold/photocraft).
- **Issues:** Report bugs or integration requests at [Avelgene/photocraft-cutout/issues](https://github.com/Avelgene/photocraft-cutout/issues).
