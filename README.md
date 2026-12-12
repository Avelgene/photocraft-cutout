# PhotoCraft Cutout

A portable, offline AI background remover for Windows, macOS (Apple Silicon), and Linux, forked from [gserect-gif/cutout-app](https://github.com/gserect-gif/cutout-app) (MIT). Use it standalone or alongside [PhotoCraft](https://github.com/storytold/photocraft).

On first launch, a guided setup recommends a default model for your hardware, locates PhotoCraft, and installs or updates the optional menu plug-ins directly from the app. All processing runs locally with built-in or custom `.onnx` models, with no installer or cloud upload.

> [!IMPORTANT]
> The optional PhotoCraft menu plug-ins require this build ([`Avelgene/photocraft-cutout`](https://github.com/Avelgene/photocraft-cutout)) to be running. They do not work standalone or with upstream Cutout.

## What's different from upstream

- **Guided first-launch setup:** Picks a default model from your GPU and RAM, detects PhotoCraft, and installs or updates the menu plug-ins in-app.
- **Optional PhotoCraft plug-ins:** Adds Mask, Cutout Layer, and Open in Editor to PhotoCraft's Filter › Plug-ins menu, with direct apply-back and one-click uninstall in Settings › PhotoCraft.
- **Dual-pane Refine Cutout:** Paint Keep on Original and Drop on Result (right-click for the opposite, middle-click drag to pan) to locally re-evaluate just that area using Standard or optional ViTMatte-Small.
- **Cutout-aware Object Eraser:** Works before or after Remove Background. After a cutout, strokes inside the subject keep your cutout alpha while edge strokes locally re-cut only that region.
- **Single-image workspace:** Removes batch mode and center-divider clutter in favor of a wider side-by-side canvas (scroll to zoom, middle-click drag to pan, hover Reset Zoom overlay), grouped Edit and Export bars, hover tooltips on all controls, and a drag/paste replace prompt.
- **Docked Style panel and 5-tab Settings:** Backgrounds, edge adjustments, directional Outer/Inner shadows (with a compass angle dial), outlines, color grading, and Style presets live in a docked **Style** panel with live preview. Model selection and export file settings (format, downscaling up to 100%, auto-crop, naming) live in five stationary Settings tabs.
- **Portable-only:** No installer. Settings, models, WebView cache, and logs stay inside `data/` next to the app.

## Download and run

Grab a portable package from [Releases](https://github.com/Avelgene/photocraft-cutout/releases):

| Platform | Package | Included models | Status |
| --- | --- | --- | --- |
| Windows (`x64`, recommended) | `PhotoCraft-Cutout_*_x64_portable.zip` (Full) | All four cutout models and Object Eraser (LaMa). Extract and run `PhotoCraft-Cutout.exe`. Requires WebView2 (preinstalled on Windows 11 and most Windows 10 PCs). | Tested |
| Windows (`x64`) | `PhotoCraft-Cutout_*_x64_portable-lite.zip` (Lite) | Fast only; download other models in Settings › Models (SHA-256 verified). Extract and run `PhotoCraft-Cutout.exe`. | Tested |
| macOS (Apple Silicon) | `PhotoCraft-Cutout_*_aarch64_macos-portable.zip` | All four cutout models (Object Eraser is an optional download). Extract and open `PhotoCraft Cutout.app`. Intel Macs are not supported. | Untested (please report issues) |
| Linux (`x86_64`) | `PhotoCraft.Cutout_*_amd64.AppImage` | All four cutout models (Object Eraser is an optional download). Run `chmod +x PhotoCraft.Cutout_*.AppImage` and launch it. | Untested (please report issues) |

All internal data (settings, models, custom `.onnx` files, themes, WebView cache, logs) stays inside `data/` next to the app. If the app folder is read-only, the app shows an error instead of writing to system temp folders.

> [!NOTE]
> Release binaries are not code-signed or Apple-notarized, so Windows SmartScreen or macOS Gatekeeper may show a security warning on first launch.

## Refine Cutout

When a cutout misses part of a subject or leaves background behind, Refine Cutout re-evaluates only the area you mark:

1. Click **Refine Cutout** after removing the background.
2. Left-click **Original** (left, green) to Keep foreground, or **Result** (right, red) to Drop background. Right-click either pane for the opposite mode, middle-click drag (or `Space` + drag) to pan, and use `[` / `]` for brush size. Overlapping strokes use whichever you painted last.
3. Click **Re-evaluate** or press `Enter` to blend the updated region into the full-resolution cutout.
4. Use `Ctrl+Z` / `Ctrl+Y` (`Cmd+Z` / `Cmd+Y` on macOS) for undo/redo, and `Esc` or `✕` to close.

Both engines run locally:

| Engine | Best for | How it works |
| --- | --- | --- |
| Standard (default) | Missed limbs, props, solid edges | Re-runs your active cutout model on a crop around your strokes and snaps edges with an edge-guided filter. No extra download. |
| ViTMatte (optional, ~104 MB) | Hair, fur, translucent fabrics, low-contrast edges | Runs ViTMatte-Small locally on a trimap built from your cutout and strokes. Prompts a one-time download in Settings › Models. |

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

Closing the window exits by default. Choose **Keep in Tray** in Quick setup or Settings › PhotoCraft to keep the menu plug-ins active in the background.

## Other editor tools

- **Object Eraser (LaMa):** Paint unwanted objects and click **Erase It** to fill them locally, either before Remove Background or afterward while keeping your cutout intact.
- **Style and presets:** Open **Style** in the Edit bar (or pick a saved preset from its upward menu) for backgrounds, edge softness/shrink/defringe, directional Outer or Inner shadows with a 45-degree snapping compass dial, outlines, and brightness/contrast/saturation. Flip and Rotate sit beside Style.
- **Export settings:** Set format (PNG, JPG, WebP), proportional downscaling (`25%` to `100%` or aspect-locked pixels capped at native size), auto-crop, and `{name}` filename patterns in **Settings › Export**, then click **Copy to Clipboard** or **Save PNG/JPG/WebP**.
- **Drag and paste:** Drop or paste an image anywhere. Replacing an open image prompts first unless "Always replace without asking" is enabled in Settings › General.
- **Performance and themes:** Optional GPU acceleration (DirectML on Windows, experimental WebGPU on Linux), low-memory mode, processing resolution controls, and Dark, Light, System, or custom `.cutouttheme` themes.

## Models

### Built-in cutout models

| Preset | Model | Speed | Best for |
| --- | --- | --- | --- |
| Fast | U²-Net-P (`u2netp.onnx`) | Quickest | Simple subjects and fast previews |
| Balanced | IS-Net (`isnet-general-use.onnx`) | Fast | General-purpose cutouts |
| Best | BiRefNet Lite (`model.onnx`) | Moderate | Hair, fur, and finer detail |
| Best+ | BiRefNet Full FP16 (`model_fp16.onnx`) | Slowest | Highest-precision exports |

### Optional downloads

Downloaded on demand from upstream Hugging Face or GitHub sources into `data/models/` with SHA-256 verification via Settings › Models:

- **Object Eraser (LaMa):** Included in Windows Portable Full; optional download on Portable Lite, macOS, and Linux.
- **Alpha Matting (ViTMatte-Small, ~104 MB):** Used by the ViTMatte option in Refine Cutout. Downloaded directly from Hugging Face (`Xenova/vitmatte-small-composition-1k`, exported from `hustvl/vitmatte-small-composition-1k`); non-commercial dataset terms apply.

### Custom `.onnx` models

In Settings › Models, click **Choose .onnx…**, enter a name and description, select the architecture and square input size, and click **Add Model**:

| Style | Typical input size | Examples |
| --- | --- | --- |
| BiRefNet style | `1024` | BiRefNet variants |
| IS-Net style | `1024` | `isnet-general-use`, `isnet-anime` |
| U2-Net style | `320` | `u2netp`, `u2net_human_seg`, `silueta` |

Imported models live in `data/custom-models/` and work in both the standalone editor and the PhotoCraft menu plug-ins.

## System requirements and privacy

- **OS:** Windows 10/11 (64-bit), macOS (Apple Silicon), or Linux `x86_64` (Ubuntu 24.04 or equivalent).
- **CPU:** 64-bit processor with AVX2.
- **RAM:** 8 GB minimum recommended. Best+ (BiRefNet Full) uses several GB; enable low-memory mode in Settings › Performance if needed.
- **GPU:** Optional. Auto in Settings › Performance uses a dedicated GPU when available and falls back to CPU.
- **Network access:** Images stay local. The app only goes online when you click Download in Settings › Models or Check for updates in Settings › General.
- **Logs:** Written to `data/cutout-perf.log`. Attach it when filing a bug on [GitHub Issues](https://github.com/Avelgene/photocraft-cutout/issues).

## License and credits

- **License:** MIT ([`LICENSE`](LICENSE)). Third-party notices and licenses are in [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md) and [`LICENSES/`](LICENSES/).
- **Upstream:** Forked from [gserect-gif/cutout-app](https://github.com/gserect-gif/cutout-app).
- **PhotoCraft:** Companion integration for [storytold/photocraft](https://github.com/storytold/photocraft). This fork exists to satisfy some personal requirements.
- **Issues:** Report bugs or integration requests at [Avelgene/photocraft-cutout/issues](https://github.com/Avelgene/photocraft-cutout/issues).
