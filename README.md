# PhotoCraft Cutout

A portable, offline AI background remover and optional companion plug-in for [PhotoCraft](https://github.com/storytold/photocraft), forked from [gserect-gif/cutout-app](https://github.com/gserect-gif/cutout-app) (MIT).

Run background removal locally on Windows, macOS (Apple Silicon), and Linux using built-in AI models or your own `.onnx` models — with no installer, no account, no cloud uploads, and no resolution limits. **PhotoCraft is optional:** you can use PhotoCraft Cutout independently as a standalone desktop app for its added features.

> [!IMPORTANT]
> If you use the PhotoCraft `.wasm` menu plug-ins (`cutout-mask.wasm`, `cutout-layer.wasm`, `cutout-editor.wasm`), they **require this build of PhotoCraft Cutout** ([`Avelgene/photocraft-cutout`](https://github.com/Avelgene/photocraft-cutout)) running in the background or system tray. They cannot run on their own or with upstream Cutout.

---

## What's Different from Upstream

Built on [gserect-gif/cutout-app](https://github.com/gserect-gif/cutout-app), **PhotoCraft Cutout** adds:

- **Refine Cutout (AI Re-evaluate + Ghost Manual Brush):** Guide the AI directly on the **Original** image to recover missed subjects or drop stubborn background areas with sharp edge detection, or touch up manually with a live **Ghost** original-image backdrop.
- **Native PhotoCraft Plug-in Integration:** Brings local, GPU-accelerated background removal (using any built-in or custom `.onnx` model) directly into PhotoCraft's **Filter › Plug-ins** menu with one-click **Mask**, **Cutout Layer**, and **Open in Editor** actions.
- **Portable-Only, Self-Contained Storage:** Ships exclusively as portable packages with all settings, models, themes, cache, and logs stored in a local `data/` directory.
- **System Tray & Tabbed Settings:** Minimizes to the tray so PhotoCraft plug-ins stay ready in one click, with settings organized into four tabs (**PhotoCraft**, **Models**, **Performance**, **Appearance**).

---

## Download & Run

Download the latest portable package from [**Releases**](https://github.com/Avelgene/photocraft-cutout/releases):

| Platform | Package | How to Run |
| --- | --- | --- |
| **Windows (`x64`, Recommended)** | `PhotoCraft-Cutout_*_x64_portable.zip` (**Full**) | Extract anywhere and run `PhotoCraft-Cutout.exe`. Includes all four cutout models and LaMa Object Eraser for immediate offline use. *(Requires Microsoft WebView2, preinstalled on Windows 11 and most Windows 10 PCs.)* |
| **Windows (`x64`)** | `PhotoCraft-Cutout_*_x64_portable-lite.zip` (**Lite**) | Extract anywhere and run `PhotoCraft-Cutout.exe`. Bundles **Fast**; download other models on demand under **Settings › Models** (SHA-256 verified). |
| **macOS (Apple Silicon)** | `PhotoCraft-Cutout_*_aarch64_macos-portable.zip` | Extract and open **PhotoCraft Cutout.app**. Intel Macs are not supported. |
| **Linux (`x86_64`)** | `PhotoCraft.Cutout_*_amd64.AppImage` | Run `chmod +x PhotoCraft.Cutout_*.AppImage` and launch directly. |

All runtime files — settings, downloaded models, custom `.onnx` models, themes, WebView profile, window state, cache, and logs — are stored in a `data/` directory beside the executable. Moving or deleting the folder leaves nothing behind in system directories.

> [!NOTE]
> Release binaries are not code-signed or Apple-notarized, so Windows SmartScreen or macOS Gatekeeper may display a security warning on launch.

---

## Refine Cutout

Automatic background removal occasionally drops part of a subject (such as an outstretched arm, bag strap, or fine hair) or leaves behind an unwanted background patch. Traditional touch-up brushes force you to trace edges by hand on a transparent canvas without seeing the original pixels underneath.

**Refine Cutout** solves both problems by pairing AI-guided re-evaluation with visual manual controls:

### AI-Guided Re-evaluation
1. Click **Refine Cutout** after running background removal.
2. Select **Keep (AI)** *(green)* to highlight missed foreground details or **Drop (AI)** *(red)* to mark leftover background, and paint loosely directly over the **Original** image where you can clearly see the subject.
3. Click **Re-evaluate**. Only the highlighted area is recalculated and blended smoothly back into the full-resolution cutout, leaving the rest of the image untouched.

Two refinement engines are available right in the toolbar:

| Engine | Best For | Extra Download | How It Works |
| --- | --- | --- | --- |
| **Local AI** *(Default)* | Missed limbs, props, clothing, and crisp object boundaries | None (`0 MB`) | Crops a padded high-resolution region around your strokes, re-runs whichever cutout model is active at full local detail, weights local foreground/background color affinity, and snaps edges with an edge-guided filter. |
| **AI Matte** *(ViTMatte-Small)* | Fine hair, fur, semi-transparent fabrics, and low-contrast or camouflaged edges | Optional `~104 MB` | Builds a trimap from the current cutout plus your **Keep/Drop** hints and runs dedicated alpha matting (ViTMatte-Small). Selecting **AI Matte** before it is installed guides you through downloading it once in **Settings › Models**. |

### Ghost Manual Brush & Unified History
- **Never paint blind:** When using manual **Brush +** or **Brush −** on the **Result** image, a toggleable **Ghost** overlay displays a faint copy of the original photo underneath the cutout so you can trace exact boundaries accurately.
- **Full Undo / Redo:** `Ctrl+Z` / `Ctrl+Y` steps cleanly across both AI **Re-evaluate** passes and manual brush strokes.

---

## PhotoCraft Plug-in Integration (Optional)

*Skip this section if you only plan to use PhotoCraft Cutout as a standalone desktop app.*

PhotoCraft Cutout bridges local ONNX AI models directly into [PhotoCraft](https://github.com/storytold/photocraft) so you can mask or cut out layers without exporting files back and forth.

### Why Use the Companion Plug-in
- **Model-Agnostic in PhotoCraft:** Whichever model is selected in PhotoCraft Cutout — **Best+ (BiRefNet Full)**, **Best**, **Balanced**, **Fast**, or any custom `.onnx` model — is automatically used whenever you trigger a plug-in in PhotoCraft.
- **Non-Destructive or Layered Workflows:** Apply cutouts directly as an editable **Layer Mask** on the active layer, generate a new transparent **Cutout Layer** above it, or pull the layer into PhotoCraft Cutout for **Refine Cutout**, edge softening, defringing, or **Object Eraser** before sending it back.
- **Managed Plug-in Lifecycle:** PhotoCraft Cutout detects whether the `.wasm` plug-ins are **Not installed**, **Update available**, or **Installed** (checking both disk and the active PhotoCraft session) and provides one-click **Install**, **Update**, or **Reinstall**.
- **Two-Way Controls & Tray Mode:** Trigger actions from PhotoCraft's **Filter › Plug-ins** menu or from PhotoCraft Cutout's home screen (**Pull Active Layer**, **Quick Mask**, **Quick Cutout**). Closing the window minimizes to the system tray by default (configurable in **Settings › PhotoCraft**) so menu plug-ins stay ready in one click.

### Setup Steps
1. **Locate `photocraft.exe`:** Open **PhotoCraft Cutout**, click the **PhotoCraft** status pill (or **Settings › PhotoCraft**), click **Choose `photocraft.exe`…**, and select your PhotoCraft executable. Standard install locations are detected automatically.
2. **Launch PhotoCraft:** Click **Launch PhotoCraft**. PhotoCraft Cutout starts `photocraft.exe` with its local loopback control bridge enabled and connects automatically using HMAC-SHA256 authentication.
3. **Install the menu plug-ins:** Click **Install Menu Plug-ins (`.wasm`)** (or **Update** / **Reinstall** when prompted).
   - While PhotoCraft is connected, all three plug-ins register live under **Filter › Plug-ins** (and auto-register on future launches when **Auto-register menu plug-ins** is enabled).
   - You can also click **Save to folder…** to export the `.wasm` files to a custom folder and point PhotoCraft's **Edit › Preferences › Plug-ins › Additional Plug-ins Folder** to it.
4. **Run from PhotoCraft:** Open **Filter › Plug-ins** in PhotoCraft and choose an action:

| Menu Action | Behavior |
| --- | --- |
| **Cutout: Mask** | Removes the background on the active layer and applies a non-destructive **Layer Mask**. |
| **Cutout: Cutout Layer** | Creates a new transparent cutout layer directly above the active layer. |
| **Cutout: Open in Editor** | Sends the active layer to PhotoCraft Cutout for model switching, **Refine Cutout**, edge adjustments, or **Object Eraser**, then returns it via **Apply as Mask** or **Apply as Cutout**. |

---

## Additional Editor Capabilities

- **Object Eraser (LaMa):** Paint over unwanted objects and click **Erase it** to inpaint locally before cutting out or exporting.
- **Edge & Compositing Tools:** Before/after comparison slider, edge softness, shrink/grow, color defringe (halo removal), drop shadow, sticker outline, color adjustments, flip/rotate, auto-crop, size presets, and reusable export presets with `{name}` / `{n}` filename templates.
- **Backgrounds & Batch Processing:** Export on transparency, solid color, angled gradient, custom image, or blurred original. Drop multiple files or folders to review cutouts in a contact sheet, flag images for **Refine Cutout**, and batch export.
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

### Optional Specialty Models

Downloaded on demand directly from their upstream Hugging Face / GitHub sources into `data/models/` under **Settings › Models** (SHA-256 verified):

- **Object Eraser (LaMa):** Bundled in Windows **Portable Full**; downloadable for **Portable Lite**, macOS, and Linux.
- **AI Matting (ViTMatte-Small, ~104 MB):** Optional trimap matting engine for **Refine Cutout › AI Matte**. Not bundled or redistributed — downloaded directly from Hugging Face (`Xenova/vitmatte-small-composition-1k`, exported from `hustvl/vitmatte-small-composition-1k`; non-commercial dataset terms apply).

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

- **License:** MIT — see [`LICENSE`](LICENSE). Third-party model and library licenses are documented in [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md).
- **Upstream:** Forked from [gserect-gif/cutout-app](https://github.com/gserect-gif/cutout-app).
- **PhotoCraft:** Companion integration for [storytold/photocraft](https://github.com/storytold/photocraft).
- **Issues:** Report bugs or integration requests at [Avelgene/photocraft-cutout/issues](https://github.com/Avelgene/photocraft-cutout/issues).
