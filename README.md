# PhotoCraft Cutout

An offline, portable AI background remover for Windows, macOS (Apple Silicon), and Linux — usable either as a standalone desktop app or as an optional companion for [PhotoCraft](https://github.com/storytold/photocraft). Forked from [gserect-gif/cutout-app](https://github.com/gserect-gif/cutout-app) (MIT).

Runs built-in or custom `.onnx` models locally with no installer, account, cloud upload, or resolution limit. If you use PhotoCraft, a built-in guided setup detects your installation (or lets you pick `photocraft.exe`), checks for missing or outdated plug-ins, and installs the **Filter › Plug-ins** menu actions directly from the app in one click.

> [!IMPORTANT]
> The optional PhotoCraft menu plug-ins require this build of PhotoCraft Cutout ([`Avelgene/photocraft-cutout`](https://github.com/Avelgene/photocraft-cutout)) to be running in the background or system tray. They cannot run on their own or with upstream Cutout.

---

## What's Different from Upstream

Built on [gserect-gif/cutout-app](https://github.com/gserect-gif/cutout-app), **PhotoCraft Cutout** adds:

- **Guided First-Launch Setup:** Recommends a default AI model for your GPU and RAM, guides PhotoCraft plug-in installation, and configures close behavior (**Exit app** or **Keep in tray**) and theme.
- **PhotoCraft Menu Plug-ins (Optional):** Adds **Mask**, **Cutout Layer**, and **Open in Editor** under PhotoCraft's **Filter › Plug-ins**, with automatic missing-plug-in detection and linked-layer context when editing layers passed from PhotoCraft.
- **Refine Cutout:** Highlight missed or leftover areas directly on the **Original** image (`Keep` / `Drop`) and press **Re-evaluate** (`Enter`) to re-run AI edge detection on just that region.
- **Portable-Only Packaging:** Stores all settings, models, themes, cache, and logs in a local `data/` folder next to the app.
- **Tabbed Settings & Docked Export Modal:** Scrollbar-free 4-tab **Settings** and a matching 4-tab **Export** dialog that docks over the **Original** pane so the live **Result** preview stays visible.

---

## Download & Run

Download the latest portable package from [**Releases**](https://github.com/Avelgene/photocraft-cutout/releases):

| Platform | Package | Included Models & Launch | Status |
| --- | --- | --- | --- |
| **Windows (`x64`, Recommended)** | `PhotoCraft-Cutout_*_x64_portable.zip` (**Full**) | All four cutout models + **Object Eraser (LaMa)**. Extract and run `PhotoCraft-Cutout.exe`. *(Requires Microsoft WebView2, preinstalled on Windows 11 and most Windows 10 PCs.)* | Tested |
| **Windows (`x64`)** | `PhotoCraft-Cutout_*_x64_portable-lite.zip` (**Lite**) | **Fast** only; download additional models on demand under **Settings › Models** (SHA-256 verified). Extract and run `PhotoCraft-Cutout.exe`. | Tested |
| **macOS (Apple Silicon)** | `PhotoCraft-Cutout_*_aarch64_macos-portable.zip` | All four cutout models (**Object Eraser** on demand). Extract and open **PhotoCraft Cutout.app**. Intel Macs are not supported. | Untested — please report issues |
| **Linux (`x86_64`)** | `PhotoCraft.Cutout_*_amd64.AppImage` | All four cutout models (**Object Eraser** on demand). Run `chmod +x PhotoCraft.Cutout_*.AppImage` and launch. | Untested — please report issues |

All runtime files (settings, models, custom `.onnx` files, themes, WebView profile, window state, cache, and logs) stay in a `data/` directory beside the executable, `.app` bundle, or `.AppImage`. Deleting the folder leaves nothing behind in system directories.

> [!NOTE]
> Release binaries are not code-signed or Apple-notarized, so Windows SmartScreen or macOS Gatekeeper may display a security warning on first launch.

---

## Refine Cutout

When automatic background removal misses part of a subject (such as an arm, bag strap, or hair) or leaves behind background patches, **Refine Cutout** lets you guide the AI on just that region without reprocessing the rest of the image.

1. Click **Refine Cutout** after removing the background.
2. Choose **Keep** *(green)* for missed foreground or **Drop** *(red)* for leftover background, then paint on the **Original** image (`E` swaps Keep/Drop, `[` / `]` changes brush size).
3. Click **Re-evaluate** (or press `Enter`). Only the highlighted region is recalculated and blended into the full-resolution cutout.
4. Use `Ctrl+Z` / `Ctrl+Y` (`Cmd+Z` / `Cmd+Y` on macOS) to undo or redo highlights and re-evaluation passes. Press `Esc` or click `✕` when finished.

| Engine | Best For | How It Works |
| --- | --- | --- |
| **Local AI** *(default, no download)* | Missed limbs, props, clothing, and crisp boundaries | Crops a padded high-resolution region around your highlights, re-runs your active cutout model, weights foreground/background color, and snaps edges with an edge-guided filter. |
| **AI Matte** *(optional, ~104 MB)* | Fine hair, fur, translucent fabrics, and low-contrast edges | Builds a trimap from your cutout and **Keep/Drop** hints and runs ViTMatte-Small alpha matting. Selecting it prompts a one-time download under **Settings › Models**. |

---

## PhotoCraft Plug-in Integration (Optional)

PhotoCraft Cutout works standalone, but if you use [PhotoCraft](https://github.com/storytold/photocraft), three `.wasm` plug-ins add direct background removal to PhotoCraft's **Filter › Plug-ins** menu using whichever model is active in PhotoCraft Cutout.

### Guided Setup
1. **Run Quick setup (or open Settings › PhotoCraft):** On first launch, PhotoCraft Cutout checks standard locations for `photocraft.exe`. If it isn't found automatically, click **Choose `photocraft.exe`…** to select it.
2. **Install the plug-ins:** Click **Install Plug-ins** (or **Update Plug-ins**). PhotoCraft Cutout checks both disk and PhotoCraft's live plug-in list, highlights any missing entries in the titlebar and home screen, and registers the plug-ins automatically when connected.
   - To export the plug-ins manually instead, use **Settings › PhotoCraft › Save to folder…** and point PhotoCraft's **Edit › Preferences › Plug-ins › Additional Plug-ins Folder** to that directory.
3. **Launch & use from PhotoCraft:** Click **Launch PhotoCraft** to start PhotoCraft with the local HMAC-SHA256 loopback bridge enabled, then run any action from **Filter › Plug-ins** (or trigger **Pull Active Layer**, **Quick Mask**, and **Quick Cutout** from the home screen):

| Menu Action | Behavior |
| --- | --- |
| **Cutout: Mask** | Removes the background on the active layer and applies a non-destructive **Layer Mask**. |
| **Cutout: Cutout Layer** | Creates a new transparent cutout layer directly above the active layer. |
| **Cutout: Open in Editor** | Opens the active layer in PhotoCraft Cutout with a **PhotoCraft** `<Document> › <Layer>` context badge (and **Unlink** option) for **Refine Cutout**, edge adjustments, or **Object Eraser**, then returns it via **Apply as Mask** or **Apply as Cutout**. |

> [!TIP]
> Closing the window exits PhotoCraft Cutout by default. Choose **Keep in tray** during Quick setup or in **Settings › PhotoCraft** to keep menu plug-ins ready in one click.

---

## Editor Capabilities

- **Object Eraser (LaMa):** Paint over unwanted objects on the **Original** image and click **Erase it** to inpaint locally before cutting out or saving.
- **Docked 4-Tab Export:** Configure **Output** (format, `{name}` / `{n}` filename templates, auto-crop, reusable presets), **Background** (transparent, color, gradient, custom image, blurred original), **Edges & Effects** (softness, shrink/grow, defringe, drop shadow, sticker outline, color adjustments), and **Size & Position** (presets, custom dimensions, flip/rotate, drag-to-position) while watching the live **Result** pane.
- **Batch Processing:** Drop multiple files or folders, inspect cutouts on a contact sheet, flag images for **Refine Cutout**, and batch export.
- **Performance & Themes:** Optional GPU acceleration (DirectML on Windows; experimental WebGPU on Linux), **Low-memory mode**, **Processing resolution** controls, and Dark, Light, System, or custom `.cutouttheme` themes.

---

## Models

### Built-in Cutout Models

| Preset | Model | Speed | Best For |
| --- | --- | --- | --- |
| **Fast** | U²-Net-P (`u2netp.onnx`) | Quickest | Simple subjects and quick previews |
| **Balanced** | IS-Net (`isnet-general-use.onnx`) | Fast | Everyday general-purpose cutouts |
| **Best** | BiRefNet Lite (`model.onnx`) | Moderate | Fine details such as hair and fur |
| **Best+** | BiRefNet Full FP16 (`model_fp16.onnx`) | Slowest | Highest-precision final exports |

### Optional On-Demand Models

Download from **Settings › Models** (fetched from upstream Hugging Face / GitHub sources into `data/models/` with SHA-256 verification):

- **Object Eraser (LaMa):** Bundled in Windows **Portable Full**; on-demand for **Portable Lite**, macOS, and Linux.
- **AI Matting (ViTMatte-Small, ~104 MB):** Powers **AI Matte** in **Refine Cutout**. Not bundled or redistributed; downloaded directly from Hugging Face (`Xenova/vitmatte-small-composition-1k`, exported from `hustvl/vitmatte-small-composition-1k`). Non-commercial dataset terms apply.

### Custom `.onnx` Models

Open **Settings › Models**, click **Choose `.onnx`…**, enter a name and description, select the matching architecture style and square input size, and click **Add model**:

| Style | Typical Input Size | Examples |
| --- | --- | --- |
| **BiRefNet style** | `1024` | BiRefNet variants |
| **IS-Net style** | `1024` | `isnet-general-use`, `isnet-anime` |
| **U2-Net style** | `320` | `u2netp`, `u2net_human_seg`, `silueta` |

Imported models are stored in `data/custom-models/` and work in both the standalone editor and all PhotoCraft menu plug-ins.

---

## System Requirements & Privacy

- **OS:** Windows 10/11 (64-bit), macOS (Apple Silicon), or Linux `x86_64` (Ubuntu 24.04 or equivalent).
- **CPU:** 64-bit processor with **AVX2** support.
- **RAM:** 8 GB minimum recommended. **Best+** (BiRefNet Full) uses several GB during inference; enable **Low-memory mode** under **Settings › Performance** on constrained systems.
- **GPU:** Optional. **Auto** under **Settings › Performance** uses a dedicated GPU when available and falls back to CPU automatically.
- **Privacy:** Images never leave your machine. Network requests occur only when you click **Download** under **Settings › Models** or **Check for updates** under **Settings › Appearance**.
- **Diagnostics:** Session logs are written to `data/cutout-perf.log` inside the portable folder. Attach this file when reporting bugs on [GitHub Issues](https://github.com/Avelgene/photocraft-cutout/issues).

---

## License & Credits

- **License:** MIT — see [`LICENSE`](LICENSE). Third-party model and library notices and license texts are in [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md) and [`LICENSES/`](LICENSES/).
- **Upstream:** Forked from [gserect-gif/cutout-app](https://github.com/gserect-gif/cutout-app).
- **PhotoCraft:** Companion integration for [storytold/photocraft](https://github.com/storytold/photocraft). This fork exists to satisfy some personal requirements.
- **Issues:** Report bugs or integration requests at [Avelgene/photocraft-cutout/issues](https://github.com/Avelgene/photocraft-cutout/issues).
