# PhotoCraft Cutout

An offline AI background remover for Windows, macOS (Apple Silicon), and Linux. It runs as a standalone portable app and can optionally act as a companion plug-in for [PhotoCraft](https://github.com/storytold/photocraft). Forked from [gserect-gif/cutout-app](https://github.com/gserect-gif/cutout-app) (MIT).

It runs built-in AI models or your own `.onnx` models locally. There is no installer, account, cloud upload, or resolution limit.

> [!IMPORTANT]
> The optional PhotoCraft menu plug-ins require this build of PhotoCraft Cutout ([`Avelgene/photocraft-cutout`](https://github.com/Avelgene/photocraft-cutout)) to be running in the background or system tray. They cannot run on their own or with upstream Cutout.

---

## What's Different from Upstream

Built on [gserect-gif/cutout-app](https://github.com/gserect-gif/cutout-app), **PhotoCraft Cutout** adds:

- **Refine Cutout:** Highlight missed or leftover areas on the **Original** image (`Keep` / `Drop`) and press **Re-evaluate** (`Enter`) to re-run AI edge detection on just that region.
- **PhotoCraft plug-ins (optional):** **Mask**, **Cutout Layer**, and **Open in Editor** actions in PhotoCraft's **Filter › Plug-ins** menu, with missing plug-in detection and clear linked-layer indicators when editing images passed from PhotoCraft.
- **First-launch Quick setup:** Recommends a default AI model based on your GPU and RAM, detects PhotoCraft and missing plug-ins, and lets you choose your close behavior (**Exit app** or **Keep in tray**) and theme.
- **Portable-only:** Settings, models, themes, cache, and logs are stored in a local `data/` directory.
- **Tabbed Settings & Export:** Scrollbar-free tabbed **Settings** (**PhotoCraft**, **Models**, **Performance**, **Appearance**) and a matching 4-tab **Export & Effects** dialog that docks over the **Original** pane so the live **Result** stays visible.

---

## Download & Run

Download the latest portable package from [**Releases**](https://github.com/Avelgene/photocraft-cutout/releases):

| Platform | Package | Included Models & How to Run |
| --- | --- | --- |
| **Windows (`x64`, Recommended)** | `PhotoCraft-Cutout_*_x64_portable.zip` (**Full**) | Includes all four cutout models and **Object Eraser (LaMa)** for immediate offline use. Extract anywhere and run `PhotoCraft-Cutout.exe`. *(Requires Microsoft WebView2, preinstalled on Windows 11 and most Windows 10 PCs.)* |
| **Windows (`x64`)** | `PhotoCraft-Cutout_*_x64_portable-lite.zip` (**Lite**) | Bundles **Fast** only; download additional models on demand under **Settings › Models** (SHA-256 verified). Extract anywhere and run `PhotoCraft-Cutout.exe`. |
| **macOS (Apple Silicon)** | `PhotoCraft-Cutout_*_aarch64_macos-portable.zip` | Includes all four cutout models (**Object Eraser** downloadable on demand). Extract and open **PhotoCraft Cutout.app**. Intel Macs are not supported. |
| **Linux (`x86_64`)** | `PhotoCraft.Cutout_*_amd64.AppImage` | Includes all four cutout models (**Object Eraser** downloadable on demand). Run `chmod +x PhotoCraft.Cutout_*.AppImage` and launch directly. |

All runtime files — settings, downloaded models, custom `.onnx` models, themes, WebView profile, window state, cache, and logs — are stored in a `data/` directory beside the executable (or beside the `.app` bundle / `.AppImage`). Moving or deleting the folder leaves nothing behind in system directories.

> [!NOTE]
> Release binaries are not code-signed or Apple-notarized, so Windows SmartScreen or macOS Gatekeeper may display a security warning on first launch.

---

## Refine Cutout

Automatic background removal can miss part of a subject (for example an arm, bag strap, or fine hair) or leave a patch of background. **Refine Cutout** lets you highlight those areas directly on the **Original** image and re-run AI edge detection on just that region.

### How to Use Refine Cutout
1. Click **Refine Cutout** after running background removal.
2. Select **Keep** *(green)* to highlight missed subject areas or **Drop** *(red)* to highlight leftover background, and paint directly on the **Original** image (`E` swaps Keep/Drop, `[` / `]` adjusts brush size).
3. Click **Re-evaluate** (or press `Enter`). Only the highlighted region is recalculated and blended into the full-resolution cutout; the rest of the image is unchanged.
4. Use `Ctrl+Z` / `Ctrl+Y` (`Cmd+Z` / `Cmd+Y` on macOS) to step through highlights and re-evaluation passes. Press `Esc` or click `✕` when finished.

**Refine Cutout** uses **Local AI** by default. It needs no extra downloads. An optional **AI Matte** engine (ViTMatte-Small) is available if you want it.

| Engine | Best For | How It Works |
| --- | --- | --- |
| **Local AI** *(default)* | Missed limbs, props, clothing, and crisp object boundaries | Crops a padded high-resolution region around your strokes, re-runs your active cutout model at full detail, weights local foreground/background color, and snaps edges with an edge-guided filter. |
| **AI Matte** *(optional, ~104 MB download)* | Fine hair, fur, semi-transparent fabrics, and low-contrast edges | Builds a trimap from the current cutout plus your **Keep/Drop** hints and runs ViTMatte-Small alpha matting. Not bundled; selecting it prompts you to download the model once under **Settings › Models**. |

---

## PhotoCraft Plug-in Integration (Optional)

This section only applies if you use [PhotoCraft](https://github.com/storytold/photocraft). PhotoCraft Cutout works without it.

Three `.wasm` plug-ins add **Cutout** actions to PhotoCraft's **Filter › Plug-ins** menu. They send the active layer to PhotoCraft Cutout, which processes it locally and returns the result.

### How It Works
- **Model:** The plug-ins use whichever model is selected in PhotoCraft Cutout (**Best+**, **Best**, **Balanced**, **Fast**, or a custom `.onnx` model).
- **Output:** Results are applied as a **Layer Mask** on the active layer or as a new transparent **Cutout Layer** above it. **Open in Editor** sends the layer to PhotoCraft Cutout with a **PhotoCraft** `<Document> › <Layer>` context badge (and **Unlink** option), promoting **Apply as Mask** / **Apply as Cutout** as the primary actions.
- **Missing plug-in detection:** PhotoCraft Cutout checks both disk and PhotoCraft's live plug-in list, highlights any missing or outdated plug-ins in the titlebar, home screen, and **Settings › PhotoCraft**, and offers one-click **Install**, **Update**, or **Reinstall**.
- **Home screen actions:** **Pull Active Layer**, **Quick Mask**, and **Quick Cutout** trigger the same operations from PhotoCraft Cutout.
- **Close behavior:** Closing the window exits PhotoCraft Cutout by default. Choose **Keep in tray** during Quick setup or in **Settings › PhotoCraft** if you want the app to stay running in the system tray for one-click PhotoCraft menu plug-ins.

### Setup
1. **Locate `photocraft.exe`:** Click the **PhotoCraft** status pill (or open **Settings › PhotoCraft**), click **Choose `photocraft.exe`…**, and select your PhotoCraft executable. Standard install locations are detected automatically.
2. **Launch PhotoCraft:** Click **Launch PhotoCraft**. PhotoCraft Cutout starts `photocraft.exe` with a local loopback control bridge and authenticates using HMAC-SHA256.
3. **Install the plug-ins:** Click **Install Menu Plug-ins** (or **Update** / **Reinstall**).
   - While PhotoCraft is connected, the plug-ins register under **Filter › Plug-ins**. They register again on later launches if **Auto-register menu plug-ins** is enabled.
   - Alternatively, click **Save to folder…** to export the `.wasm` files, then set PhotoCraft's **Edit › Preferences › Plug-ins › Additional Plug-ins Folder** to that folder.
4. **Run from PhotoCraft:** Open **Filter › Plug-ins** in PhotoCraft and choose an action:

| Menu Action | Behavior |
| --- | --- |
| **Cutout: Mask** | Removes the background on the active layer and applies a non-destructive **Layer Mask**. |
| **Cutout: Cutout Layer** | Creates a new transparent cutout layer directly above the active layer. |
| **Cutout: Open in Editor** | Sends the active layer to PhotoCraft Cutout for model switching, **Refine Cutout**, edge adjustments, or **Object Eraser**, then returns it via **Apply as Mask** or **Apply as Cutout**. |

---

## Additional Editor Capabilities

- **Object Eraser (LaMa):** Paint over unwanted objects on the original image and click **Erase it** to inpaint locally before cutting out or exporting.
- **Tabbed Export & Effects:** Configure **Output** (format, filename pattern, auto-crop, reusable presets), **Background** (transparent, color, gradient, custom image, blurred original), **Edges & Effects** (softness, shrink/grow, defringe, drop shadow, sticker outline, color adjustments), and **Size & Position** (presets, custom size, flip/rotate, drag-to-position) while keeping the live **Result** preview in view.
- **Batch Processing:** Drop multiple files or folders to review cutouts in a contact sheet, flag images for **Refine Cutout**, and batch export.
- **Performance & Appearance:** Optional GPU acceleration (DirectML on Windows, experimental WebGPU on Linux), **Low-memory mode**, **Processing resolution** controls, and Light, Dark, System, or custom `.cutouttheme` themes.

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

These download from their upstream Hugging Face / GitHub sources into `data/models/` when you click **Download** under **Settings › Models** (SHA-256 verified):

- **Object Eraser (LaMa):** Bundled in Windows **Portable Full**; downloadable for **Portable Lite**, macOS, and Linux.
- **AI Matting (ViTMatte-Small, ~104 MB):** Powers the optional **AI Matte** engine in **Refine Cutout**. Not bundled or redistributed; downloaded from Hugging Face (`Xenova/vitmatte-small-composition-1k`, exported from `hustvl/vitmatte-small-composition-1k`). Non-commercial dataset terms apply.

### Importing Custom `.onnx` Models

Open **Settings › Models**, click **Choose `.onnx` file…**, enter a name and description, select the matching preprocessing style and input size, and click **Add model**:

| Style | Typical Input Size | Examples |
| --- | --- | --- |
| **BiRefNet style** | `1024` | BiRefNet variants |
| **IS-Net style** | `1024` | `isnet-general-use`, `isnet-anime` |
| **U2-Net style** | `320` | `u2netp`, `u2net_human_seg`, `silueta` |

Imported models are stored in `data/custom-models/` and work across both the standalone editor and all PhotoCraft menu plug-ins.

---

## System Requirements & Privacy

- **OS:** Windows 10/11 (64-bit), macOS (Apple Silicon), or Linux `x86_64` (Ubuntu 24.04 or equivalent).
- **CPU:** 64-bit processor with **AVX2** support.
- **RAM:** 8 GB minimum recommended. **Best+** (BiRefNet Full) uses several GB during inference; enable **Low-memory mode** under **Settings › Performance** on constrained systems.
- **GPU:** Optional. **Auto** under **Settings › Performance** uses a dedicated GPU when available and falls back to CPU automatically.
- **Offline Processing:** Images never leave your machine. Network requests occur only when you click **Download** under **Settings › Models** or **Check for updates** under **Settings › Appearance**.
- **Diagnostics:** Session logs are written to `data/cutout-perf.log` inside the portable directory. Attach this file when opening an issue on [GitHub Issues](https://github.com/Avelgene/photocraft-cutout/issues).

---

## License & Credits

- **License:** MIT — see [`LICENSE`](LICENSE). Third-party model and library notices and license texts are in [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md) and [`LICENSES/`](LICENSES/).
- **Upstream:** Forked from [gserect-gif/cutout-app](https://github.com/gserect-gif/cutout-app).
- **PhotoCraft:** Companion integration for [storytold/photocraft](https://github.com/storytold/photocraft). This fork exists to satisfy some personal requirements.
- **Issues:** Report bugs or integration requests at [Avelgene/photocraft-cutout/issues](https://github.com/Avelgene/photocraft-cutout/issues).
