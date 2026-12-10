# PhotoCraft Cutout

A portable, offline AI background remover and companion plug-in for [PhotoCraft](https://github.com/storytold/photocraft), forked from [gserect-gif/cutout-app](https://github.com/gserect-gif/cutout-app) (MIT).

Process images locally with built-in AI models or your own `.onnx` models on Windows, macOS (Apple Silicon), and Linux — with no installer, no account, no cloud uploads, and no resolution limits. **PhotoCraft is optional:** you can use PhotoCraft Cutout independently as a standalone desktop app if you simply want the new features (such as **Refine Cutout** and portable directory-local storage).

> [!IMPORTANT]
> The PhotoCraft `.wasm` menu plug-ins (`cutout-mask.wasm`, `cutout-layer.wasm`, `cutout-editor.wasm`) **require this build of PhotoCraft Cutout** ([`Avelgene/photocraft-cutout`](https://github.com/Avelgene/photocraft-cutout)) running in the background or system tray. They do not work standalone or with upstream Cutout.

---

## What's Different from Upstream

Built on [gserect-gif/cutout-app](https://github.com/gserect-gif/cutout-app), **PhotoCraft Cutout** adds:

- **PhotoCraft Companion & Menu Plug-ins:** Connects directly to PhotoCraft and registers **Mask**, **Cutout Layer**, and **Open in Editor** actions under **Filter › Plug-ins**, using whichever built-in or custom `.onnx` model is active. Includes automatic plug-in detection with one-click install, update, and reinstall.
- **Refine Cutout:** Highlight missed regions directly on the **Original** image (**Keep (AI)** / **Drop (AI)**) and click **Re-evaluate** using **Local AI** (default) or optional **AI Matte (ViTMatte)**. Manual brushes include a toggleable **Ghost** original-image overlay for accurate edge work.
- **Portable-Only, Self-Contained Storage:** Ships exclusively as portable packages with no installer. All settings, models, themes, cache, window state, and logs stay inside a local `data/` directory beside the app.
- **System Tray & Tabbed Settings:** Minimizes to the tray so PhotoCraft plug-ins remain ready in one click, paired with a four-tab Settings dialog (**PhotoCraft**, **Models**, **Performance**, **Appearance**).

---

## Download & Run

Download the latest portable package from [**Releases**](https://github.com/Avelgene/photocraft-cutout/releases):

| Platform | Package | Notes |
| --- | --- | --- |
| **Windows (`x64`, Recommended)** | `PhotoCraft-Cutout_*_x64_portable.zip` (**Full**) | Includes all four cutout models and LaMa Object Eraser for immediate offline use. |
| **Windows (`x64`)** | `PhotoCraft-Cutout_*_x64_portable-lite.zip` (**Lite**) | Smaller download bundling **Fast**; download other models on demand under **Settings › Models** (SHA-256 verified). |
| **macOS (Apple Silicon)** | `PhotoCraft-Cutout_*_aarch64_macos-portable.zip` | Extract and run **PhotoCraft Cutout.app**. Intel Macs are not supported. |
| **Linux (`x86_64`)** | `PhotoCraft.Cutout_*_amd64.AppImage` | Run `chmod +x PhotoCraft.Cutout_*.AppImage` and launch directly. |

On Windows, extract the ZIP anywhere and run `PhotoCraft-Cutout.exe` *(requires Microsoft WebView2, preinstalled on Windows 11 and most Windows 10 systems)*.

All application data — settings, downloaded models, imported `.onnx` models, themes, WebView profile, cache, and logs — is stored in a `data/` directory next to the executable. Moving or deleting the folder leaves nothing behind in system directories.

> [!NOTE]
> Release binaries are not code-signed or Apple-notarized, so Windows SmartScreen or macOS Gatekeeper may display a security warning on launch.

---

## PhotoCraft Setup (Optional)

*PhotoCraft is not required. Skip this section if you only want to use PhotoCraft Cutout as a standalone desktop app.*

1. **Locate `photocraft.exe`:** Open **PhotoCraft Cutout**, select the **PhotoCraft** status pill (or open **Settings › PhotoCraft**), click **Choose `photocraft.exe`…**, and select your PhotoCraft executable. Standard install paths are auto-detected.
2. **Launch PhotoCraft:** Click **Launch PhotoCraft**. PhotoCraft Cutout starts `photocraft.exe` with its local control bridge enabled and connects automatically.
3. **Install the menu plug-ins:** Under **Settings › PhotoCraft**, PhotoCraft Cutout reports whether the `.wasm` plug-ins are **Not installed**, **Update available**, or **Installed**, and provides one-click **Install**, **Update**, or **Reinstall** actions.
   - When PhotoCraft is connected, plug-ins register live in **Filter › Plug-ins** (and auto-register on subsequent launches when **Auto-register menu plug-ins** is enabled).
   - Alternatively, click **Save to folder…** to export the `.wasm` files to a custom directory and point PhotoCraft's **Edit › Preferences › Plug-ins › Additional Plug-ins Folder** to it.
4. **Select a model and run from PhotoCraft:** Pick any built-in or custom `.onnx` model in PhotoCraft Cutout, then open **Filter › Plug-ins** in PhotoCraft:

| Menu Action | Behavior |
| --- | --- |
| **Cutout: Mask** | Removes the background on the active layer and applies a non-destructive **Layer Mask**. |
| **Cutout: Cutout Layer** | Creates a new transparent cutout layer directly above the active layer. |
| **Cutout: Open in Editor** | Sends the active layer to PhotoCraft Cutout for model switching, **Refine Cutout**, edge adjustments, or **Object Eraser**, then returns the result via **Apply as Mask** or **Apply as Cutout**. |

> [!TIP]
> Closing the window minimizes PhotoCraft Cutout to the system tray by default (configurable in **Settings › PhotoCraft**) so PhotoCraft menu actions stay available in one click.

---

## Editor Capabilities

- **Refine Cutout:** Highlight missed foreground or leftover background on the **Original** image (**Keep (AI)** / **Drop (AI)**) and click **Re-evaluate**. Uses **Local AI** by default (high-resolution crop re-evaluation with edge-guided snapping, zero extra download) or optional **AI Matte (ViTMatte, ~104 MB)** for low-contrast edges and hair. Manual **Brush +** / **Brush −** includes a toggleable **Ghost** overlay of the original image.
- **Object Eraser (LaMa):** Paint over unwanted objects and click **Erase it** to inpaint locally before cutting out or exporting.
- **Edge & Compositing Controls:** Before/after comparison slider, edge softness, shrink/grow, color defringe (halo removal), drop shadow, sticker outline, color adjustments, flip/rotate, auto-crop, size presets, and reusable export presets with `{name}` / `{n}` filename templates.
- **Backgrounds & Batch Processing:** Export on transparency, solid color, angled gradient, custom image, or blurred original. Drop multiple files or folders to inspect cutouts in a contact sheet, flag edges for refinement, and batch export.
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

Downloadable on demand into `data/models/` under **Settings › Models**:

- **Object Eraser (LaMa):** Bundled in Windows **Portable Full**; downloadable for **Portable Lite**, macOS, and Linux.
- **AI Matting (ViTMatte-Small, ~104 MB):** Optional trimap matting engine for **Refine Cutout › AI Matte**.

### Importing Custom `.onnx` Models

Open **Settings › Models**, click **Choose `.onnx` file…**, enter a name and description, select the matching preprocessing style and input size, and click **Add model**:

| Style | Typical Input Size | Examples |
| --- | --- | --- |
| **BiRefNet style** | `1024` | BiRefNet variants |
| **IS-Net style** | `1024` | `isnet-general-use`, `isnet-anime` |
| **U2-Net style** | `320` | `u2netp`, `u2net_human_seg`, `silueta` |

Imported models are stored in `data/custom-models/` and work everywhere, including PhotoCraft's **Cutout: Mask** and **Cutout: Cutout Layer** plug-ins.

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
