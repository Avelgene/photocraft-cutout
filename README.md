# PhotoCraft Cutout

PhotoCraft Cutout is a portable, offline AI background remover for Windows, macOS (Apple Silicon), and Linux, forked from [gserect-gif/cutout-app](https://github.com/gserect-gif/cutout-app) (MIT). You can use it on its own as a desktop editor or pair it with [PhotoCraft](https://github.com/storytold/photocraft).

On first launch, a guided setup screen recommends a default model for your hardware, finds PhotoCraft (or lets you point to `photocraft.exe`), checks for missing or outdated plug-ins, and installs the PhotoCraft menu plug-ins directly from the app. Everything runs locally using built-in or custom `.onnx` models, with no installer or cloud upload.

> [!IMPORTANT]
> The optional PhotoCraft menu plug-ins require this build of PhotoCraft Cutout ([`Avelgene/photocraft-cutout`](https://github.com/Avelgene/photocraft-cutout)) to be running. They do not work on their own or with upstream Cutout.

## What's different from upstream

- **Guided first-launch setup:** Recommends a default model from your GPU and RAM, detects PhotoCraft (or lets you point to `photocraft.exe`), checks for missing or outdated menu plug-ins, and installs them from inside the app.
- **PhotoCraft integration (optional):** Adds Mask, Cutout Layer, and Open in Editor actions under PhotoCraft's Filter › Plug-ins menu. Layers sent from PhotoCraft show a linked header so you can apply results back directly, and plug-ins can be installed, updated, or uninstalled cleanly from Settings › PhotoCraft.
- **Dual-pane Refine Cutout:** Paint Keep hints on Original and Drop hints on Result (with right-click for the opposite mode and middle-click drag to pan) and re-evaluate just that area locally using either the Standard engine or optional ViTMatte-Small.
- **Single-image editor workflow:** Removes multi-image batch mode in favor of a single-image workspace with grouped Edit and Export footer controls, center-divider zoom/compare/flip/rotate tools, unified Object Eraser output in the Result pane, and a confirmation prompt when dragging or pasting over an open image.
- **Strict portable containment:** Portable-only packages with no installer. All internal settings, models, WebView cache, and logs stay inside `data/` next to the app, and nothing is written outside its folder unless you explicitly export a file or install PhotoCraft plug-ins.
- **Tabbed Settings and docked Export dialog:** Settings are split into four stationary tabs (PhotoCraft, Models, Performance, General). The Export dialog docks over the Original pane with proportional scaling, saved presets, and explicit cancel/apply buttons so you can see live changes on the Result pane.

## Download and run

Grab a portable package from [Releases](https://github.com/Avelgene/photocraft-cutout/releases):

| Platform | Package | Included models | Status |
| --- | --- | --- | --- |
| Windows (`x64`, recommended) | `PhotoCraft-Cutout_*_x64_portable.zip` (Full) | All four cutout models and Object Eraser (LaMa). Extract and run `PhotoCraft-Cutout.exe`. Requires WebView2 (preinstalled on Windows 11 and most Windows 10 PCs). | Tested |
| Windows (`x64`) | `PhotoCraft-Cutout_*_x64_portable-lite.zip` (Lite) | Fast only; download other models in Settings › Models (SHA-256 verified). Extract and run `PhotoCraft-Cutout.exe`. | Tested |
| macOS (Apple Silicon) | `PhotoCraft-Cutout_*_aarch64_macos-portable.zip` | All four cutout models (Object Eraser is an optional download). Extract and open `PhotoCraft Cutout.app`. Intel Macs are not supported. | Untested (please report issues) |
| Linux (`x86_64`) | `PhotoCraft.Cutout_*_amd64.AppImage` | All four cutout models (Object Eraser is an optional download). Run `chmod +x PhotoCraft.Cutout_*.AppImage` and launch it. | Untested (please report issues) |

Settings, downloaded models, custom `.onnx` files, themes, WebView cache, and logs are saved inside `data/` beside the executable (or beside the `.app` / `.AppImage`). If the app folder is read-only, the app displays an error instead of writing to system temp directories.

> [!NOTE]
> Release binaries are not code-signed or Apple-notarized, so Windows SmartScreen or macOS Gatekeeper may show a security warning on first launch.

## Refine Cutout

If background removal misses part of a subject (like an arm or strap) or leaves background behind, Refine Cutout re-evaluates only the area you mark:

1. Click **Refine Cutout** after removing the background.
2. Left-click on the **Original** image (left, green) to Keep missed foreground, or on the **Result** image (right, red) to Drop leftover background. Right-click on either pane to paint the opposite mode, middle-click drag (or `Space` + drag) to pan when zoomed, and use `[` / `]` to change brush size. Overlapping strokes use whichever one you painted most recently.
3. Click **Re-evaluate** or press `Enter`. Only the marked region is updated and blended back into the full-resolution cutout.
4. Press `Ctrl+Z` / `Ctrl+Y` (`Cmd+Z` / `Cmd+Y` on macOS) to step through highlights and passes, and `Esc` or `✕` to close.

Both refinement engines run locally on your machine. The difference is which model they use:

| Engine | Best for | How it works |
| --- | --- | --- |
| Standard (default) | Missed limbs, props, and solid edges | Uses your active included (or custom) cutout model on a crop around your strokes, then snaps edges with an edge-guided filter. Needs no extra download. |
| ViTMatte (optional, ~104 MB) | Hair, fur, semi-transparent fabrics, and low-contrast edges | Builds a trimap from your cutout and Keep/Drop strokes and runs ViTMatte-Small locally. Selecting it prompts a one-time download in Settings › Models. |

## PhotoCraft plug-ins (optional)

You do not need PhotoCraft to use PhotoCraft Cutout. If you do use [PhotoCraft](https://github.com/storytold/photocraft), three `.wasm` plug-ins let you run background removal from PhotoCraft's Filter › Plug-ins menu using whichever model is currently selected in PhotoCraft Cutout.

### Guided setup

1. Open Quick setup on first launch (or go to Settings › PhotoCraft). Standard install folders are checked automatically; if PhotoCraft isn't found, click **Choose photocraft.exe…** to pick it.
2. Click **Install Plug-ins** (or **Update Plug-ins**). The app checks both disk and PhotoCraft's live plug-in list, flags missing plug-ins in the titlebar and home screen, and registers them when PhotoCraft is connected. You can also use **Save to Folder…** in Settings › PhotoCraft and point PhotoCraft's Edit › Preferences › Plug-ins › Additional Plug-ins Folder to that directory, or click **Uninstall** to remove our `.wasm` files and unregister them from PhotoCraft.
3. Click **Launch PhotoCraft** to start it with the local HMAC-SHA256 loopback bridge enabled, then run an action under Filter › Plug-ins (or use Pull Active Layer, Quick Mask, or Quick Cutout from the home screen):

| Menu action | What it does |
| --- | --- |
| Cutout: Mask | Removes the background on the active layer and applies a non-destructive layer mask. |
| Cutout: Cutout Layer | Adds a new transparent cutout layer above the active layer. |
| Cutout: Open in Editor | Sends the active layer to PhotoCraft Cutout (showing the document and layer name at the top, with an Unlink option) so you can switch models, refine edges, or erase objects before clicking Apply as Mask or Apply as Cutout (or Apply as Layer after Object Eraser). |

Closing the window exits the app by default. If you want the menu plug-ins to stay ready in the background, pick **Keep in Tray** during Quick setup or in Settings › PhotoCraft.

## Other editor tools

- **Object Eraser (LaMa):** Paint over unwanted objects on the Original image and click **Erase It** to fill them in locally into the Result pane, where you can compare, copy, export, undo back to a prior cutout, or run Remove Background next.
- **Export dialog:** Set output format (PNG, JPG, WebP), proportional scaling (`25%` to `200%` or linked pixel dimensions), filename patterns (`{name}`), auto-crop, saved presets (also switchable from the footer preset menu), backgrounds (transparent, solid color, gradient, image, or blurred original), and edge/color adjustments (softness, shrink/grow, defringe, drop shadow, outline, brightness/contrast/saturation). Flip and rotate controls sit on the center divider next to zoom and compare.
- **Drag and paste:** Drop or paste an image anywhere in the window. If an image is already loaded, the app asks before replacing it (you can enable "Always replace without asking" in the prompt or in Settings › General).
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

Downloaded on demand from upstream Hugging Face or GitHub sources into `data/models/` with SHA-256 verification when you click **Download** in Settings › Models:

- **Object Eraser (LaMa):** Included in Windows Portable Full; optional download on Portable Lite, macOS, and Linux.
- **Alpha Matting (ViTMatte-Small, ~104 MB):** Used by the ViTMatte option in Refine Cutout. Not bundled or redistributed; downloaded directly from Hugging Face (`Xenova/vitmatte-small-composition-1k`, exported from `hustvl/vitmatte-small-composition-1k`). Non-commercial dataset terms apply.

### Custom `.onnx` models

In Settings › Models, click **Choose .onnx…**, enter a name and description, pick the architecture style and square input size, and click **Add Model**:

| Style | Typical input size | Examples |
| --- | --- | --- |
| BiRefNet style | `1024` | BiRefNet variants |
| IS-Net style | `1024` | `isnet-general-use`, `isnet-anime` |
| U2-Net style | `320` | `u2netp`, `u2net_human_seg`, `silueta` |

Imported models are saved under `data/custom-models/` and work in both the standalone editor and the PhotoCraft menu plug-ins.

## System requirements and privacy

- **OS:** Windows 10/11 (64-bit), macOS (Apple Silicon), or Linux `x86_64` (Ubuntu 24.04 or equivalent).
- **CPU:** 64-bit processor with AVX2 support.
- **RAM:** 8 GB minimum recommended. Best+ (BiRefNet Full) uses several GB while running; turn on low-memory mode in Settings › Performance if memory is tight.
- **GPU:** Optional. Auto in Settings › Performance uses a dedicated GPU when available and falls back to CPU otherwise.
- **Network access:** Images stay local. The app only connects to the internet when you click Download in Settings › Models or Check for updates in Settings › General.
- **Logs:** Session logs are written to `data/cutout-perf.log`. Attach that file when filing a bug on [GitHub Issues](https://github.com/Avelgene/photocraft-cutout/issues).

## License and credits

- **License:** MIT (see [`LICENSE`](LICENSE)). Third-party model and library notices and license texts are in [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md) and [`LICENSES/`](LICENSES/).
- **Upstream:** Forked from [gserect-gif/cutout-app](https://github.com/gserect-gif/cutout-app).
- **PhotoCraft:** Companion integration for [storytold/photocraft](https://github.com/storytold/photocraft). This fork exists to satisfy some personal requirements.
- **Issues:** Report bugs or integration requests at [Avelgene/photocraft-cutout/issues](https://github.com/Avelgene/photocraft-cutout/issues).
