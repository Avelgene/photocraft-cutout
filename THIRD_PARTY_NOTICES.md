# Third-party notices

PhotoCraft Cutout is released under the MIT License (see `LICENSE`). It uses the AI
models and libraries below, each under its own license.

## Bundled AI models

| Cutout name | File | Model | License | Source |
| --- | --- | --- | --- | --- |
| Fast | `u2netp.onnx` | U²-Net-P (Qin et al.) | Apache-2.0 | https://github.com/xuebinqin/U-2-Net |
| Balanced | `isnet-general-use.onnx` | IS-Net general use (Qin et al., ECCV 2022), ONNX export from rembg | Apache-2.0 | https://github.com/xuebinqin/DIS |
| Best | `model.onnx` | BiRefNet_lite (Zheng et al.), ONNX export by onnx-community | MIT | https://huggingface.co/onnx-community/BiRefNet_lite-ONNX |
| Best+ | `model_fp16.onnx` | BiRefNet (Zheng et al.), fp16 ONNX export by onnx-community | MIT | https://huggingface.co/onnx-community/BiRefNet-ONNX |
| Object eraser *(Windows Full only; on-demand elsewhere)* | `lama_fp32.onnx` | LaMa, Large Mask Inpainting (Suvorov et al.), ONNX export by Carve | Apache-2.0 | https://github.com/advimman/lama and https://huggingface.co/Carve/LaMa-ONNX |

## Optional on-demand model (not redistributed)

| Cutout name | File | Model | License | Direct upstream source |
| --- | --- | --- | --- | --- |
| AI Matting (Refine Cutout › AI Matte) | `vitmatte_small.onnx` | ViTMatte-Small (Yao et al., HUST Vision Lab), ONNX export by Xenova (Hugging Face transformers.js) | MIT (code) / Apache-2.0 (HF model card); trained on Composition-1k (non-commercial dataset terms) | https://github.com/hustvl/ViTMatte and https://huggingface.co/Xenova/vitmatte-small-composition-1k |

Notes:

- The weights are used unmodified. PhotoCraft Cutout runs them locally and sends
  nothing anywhere.
- **ViTMatte-Small** is optional and is not bundled or re-hosted in PhotoCraft
  Cutout releases. **Refine Cutout** uses Local AI by default. If you choose to
  download it in **Settings › Models**, the app fetches the unmodified ONNX export
  directly from Hugging Face (`Xenova/vitmatte-small-composition-1k`, derived
  from `hustvl/vitmatte-small-composition-1k`) and verifies its SHA-256.
  Because it was trained on Composition-1k (Adobe Deep Image Matting), its
  training-dataset license restricts derived models to non-commercial use.
- Full third-party license texts are included in the `LICENSES/` directory
  distributed with PhotoCraft Cutout (`Apache-2.0.txt`, `BSD-3-Clause-Dawn.txt`,
  `MIT-BiRefNet.txt`, `MIT-ONNXRuntime.txt`, and `LICENSES/DirectML/` on Windows).
- The Apache-2.0 license text is in `LICENSES/Apache-2.0.txt` (also at
  https://www.apache.org/licenses/LICENSE-2.0).
- The MIT license text for BiRefNet is in `LICENSES/MIT-BiRefNet.txt` (also at
  https://github.com/ZhengPeng7/BiRefNet/blob/main/LICENSE).
- The IS-Net authors license their code under Apache-2.0 and publish the
  DIS5K training dataset under separate terms of use. PhotoCraft Cutout does not
  redistribute that dataset.
- The LaMa authors license their code under Apache-2.0; the model was trained on
  Places2 (academic/non-commercial dataset terms). PhotoCraft Cutout does not
  redistribute that dataset.

## Libraries

| Library | License |
| --- | --- |
| Tauri | MIT or Apache-2.0 |
| Tauri plugins (dialog, opener) | MIT or Apache-2.0 |
| tauri-plugin-drag / drag-rs (CrabNebula) | MIT or Apache-2.0 |
| ONNX Runtime (via the `ort` crate) | MIT (see `LICENSES/MIT-ONNXRuntime.txt`) |
| DirectML (Microsoft), used for GPU acceleration on Windows | Distributed by Microsoft under its own terms (see `LICENSES/DirectML/` in Windows packages and https://github.com/microsoft/DirectML) |
| Dawn (Google), shipped as `libwebgpu_dawn.so` for experimental GPU acceleration on Linux | BSD-3-Clause (see `LICENSES/BSD-3-Clause-Dawn.txt` and https://dawn.googlesource.com/dawn/+/refs/heads/main/LICENSE) |
| `ureq` (used for update checks and user-requested model downloads) | MIT or Apache-2.0 |
| `windows` crate (Microsoft), used to detect graphics cards | MIT or Apache-2.0 |
| `image` crate | MIT or Apache-2.0 |
| `arboard` (clipboard image round-trip for PhotoCraft integration) | MIT or Apache-2.0 |
| `hmac` and `getrandom` (PhotoCraft control protocol challenge authentication) | MIT or Apache-2.0 |
| Transitive MPL-2.0 Rust crates (`cssparser`, `cssparser-macros`, `dtoa-short`, `option-ext`, `selectors`) | MPL-2.0 (used unmodified; source available at https://crates.io and https://www.mozilla.org/en-US/MPL/2.0/) |

Linux `.AppImage` packages also include unmodified runtime shared libraries from Ubuntu 24.04 (licensed under their respective open-source licenses such as LGPL, MIT, Apache-2.0, and BSD; corresponding source packages are available from Ubuntu).

The full dependency list is in `package.json`, `src-tauri/Cargo.toml`, `src-tauri/Cargo.lock`, and `photocraft-plugins/Cargo.toml`.
