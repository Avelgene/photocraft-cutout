//! On-demand model downloads directly from upstream sources.
//!
//! Portable Lite ships only the Fast model, and optional specialty models such
//! as AI Matte (ViTMatte-Small) are never redistributed in PhotoCraft Cutout
//! releases. When the user clicks Download in Settings > Models, the app
//! streams the file directly from its upstream Hugging Face or GitHub source
//! into a `.part` file with progress, verifies the exact byte size and SHA-256
//! checksum, and only then moves it into `data/models/`. A failed, cancelled,
//! or corrupted download never leaves a partial file behind.

use std::io::{Read, Write};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use serde::Serialize;
use sha2::{Digest, Sha256};
use tauri::Emitter;

use crate::inference::{self, ModelId};
use crate::AppError;

/// The four bundled cutout models, by the key the frontend uses.
const BUNDLED_KEYS: [&str; 4] = ["fast", "balanced", "best", "best-plus"];

/// The object-eraser model has its own key. It is downloaded the same way as
/// the cutout models (and listed with them in Settings > Models).
pub const ERASER_KEY: &str = "eraser";

/// Optional AI Matting (ViTMatte-Small) model for Refine Cutout's prompt-aware
/// matting mode. Downloaded directly from Hugging Face (never redistributed).
pub const REFINER_KEY: &str = "refiner";

struct UpstreamModel {
    key: &'static str,
    url: &'static str,
    size: u64,
    sha256: &'static str,
}

/// Pinned upstream model downloads with verified byte lengths and SHA-256
/// checksums so PhotoCraft Cutout never needs to re-host model weights on its
/// own GitHub Releases.
const UPSTREAM_MODELS: &[UpstreamModel] = &[
    UpstreamModel {
        key: "fast",
        url: "https://github.com/danielgatis/rembg/releases/download/v0.0.0/u2netp.onnx",
        size: 4_574_861,
        sha256: "309c8469258dda742793dce0ebea8e6dd393174f89934733ecc8b14c76f4ddd8",
    },
    UpstreamModel {
        key: "balanced",
        url: "https://github.com/danielgatis/rembg/releases/download/v0.0.0/isnet-general-use.onnx",
        size: 178_648_008,
        sha256: "60920e99c45464f2ba57bee2ad08c919a52bbf852739e96947fbb4358c0d964a",
    },
    UpstreamModel {
        key: "best",
        url: "https://huggingface.co/onnx-community/BiRefNet_lite-ONNX/resolve/main/onnx/model.onnx",
        size: 224_005_088,
        sha256: "5600024376f572a557870a5eb0afb1e5961636bef4e1e22132025467d0f03333",
    },
    UpstreamModel {
        key: "best-plus",
        url: "https://huggingface.co/onnx-community/BiRefNet-ONNX/resolve/main/onnx/model_fp16.onnx",
        size: 489_666_272,
        sha256: "3654c741eb80bd926ada8fed1713b506ccf8d30eb1f6487e87eb9f234f33df09",
    },
    UpstreamModel {
        key: ERASER_KEY,
        url: "https://huggingface.co/Carve/LaMa-ONNX/resolve/main/lama_fp32.onnx",
        size: 208_044_816,
        sha256: "1faef5301d78db7dda502fe59966957ec4b79dd64e16f03ed96913c7a4eb68d6",
    },
    // Direct ONNX export of hustvl/vitmatte-small-composition-1k by Hugging Face's
    // transformers.js maintainer (Xenova), pinned to commit 5e04250c.
    UpstreamModel {
        key: REFINER_KEY,
        url: "https://huggingface.co/Xenova/vitmatte-small-composition-1k/resolve/5e04250c42d7a03dc125b13adb415a47584ec60b/onnx/model.onnx",
        size: 103_885_865,
        sha256: "bf28d2e0be2c073286e88d60ad649d7123da2749a2d99133fd1098d5887e0225",
    },
];

fn upstream_for_key(key: &str) -> Result<&'static UpstreamModel, AppError> {
    UPSTREAM_MODELS
        .iter()
        .find(|m| m.key == key)
        .ok_or_else(|| AppError::Io("Unknown model.".into()))
}

/// Set when the user clicks Cancel on a running download.
static CANCEL: AtomicBool = AtomicBool::new(false);

/// True while a download runs. Only one runs at a time: the models are large
/// and running two together would only slow both down.
static BUSY: AtomicBool = AtomicBool::new(false);

struct BusyGuard;

impl Drop for BusyGuard {
    fn drop(&mut self) {
        BUSY.store(false, Ordering::SeqCst);
    }
}

/// Folder for models the user downloaded. Lives inside the portable `data/models` folder.
fn downloaded_dir(_app: &tauri::AppHandle) -> Result<PathBuf, AppError> {
    Ok(crate::portable::downloaded_models_dir())
}

/// Where a downloaded file with this name would be, if it exists.
pub fn downloaded_file(app: &tauri::AppHandle, filename: &str) -> Option<PathBuf> {
    let path = downloaded_dir(app).ok()?.join(filename);
    path.exists().then_some(path)
}

/// Where a downloaded copy of a bundled model would be, if it exists. Used by
/// `resolve_model_path` in lib.rs after the portable folder's bundled copy.
pub fn downloaded_path(app: &tauri::AppHandle, model: ModelId) -> Option<PathBuf> {
    downloaded_file(app, model.filename())
}

/// One bundled or optional model, as the Settings screen shows it.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BundledModelStatus {
    key: String,
    /// The model file is on this computer (bundled or downloaded).
    installed: bool,
    /// The file is a download (so it can be removed again to free disk space).
    downloaded: bool,
}

#[tauri::command]
pub fn bundled_models_status(app: tauri::AppHandle) -> Vec<BundledModelStatus> {
    let mut list: Vec<BundledModelStatus> = BUNDLED_KEYS
        .iter()
        .filter_map(|key| {
            let id = ModelId::from_key(key)?;
            let installed = crate::resolve_model_path(&app, id).exists();
            let downloaded = downloaded_path(&app, id).is_some();
            Some(BundledModelStatus {
                key: key.to_string(),
                installed,
                downloaded,
            })
        })
        .collect();
    list.push(BundledModelStatus {
        key: ERASER_KEY.to_string(),
        installed: crate::resolve_eraser_path(&app).exists(),
        downloaded: downloaded_file(&app, crate::eraser::ERASER_FILE).is_some(),
    });
    list.push(BundledModelStatus {
        key: REFINER_KEY.to_string(),
        installed: crate::resolve_refiner_path(&app).exists(),
        downloaded: downloaded_file(&app, crate::refiner::REFINER_FILE).is_some(),
    });
    list
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct DownloadProgress {
    key: String,
    /// "starting", "downloading", "verifying" or "done".
    phase: &'static str,
    downloaded: u64,
    total: u64,
}

fn emit(app: &tauri::AppHandle, key: &str, phase: &'static str, downloaded: u64, total: u64) {
    let _ = app.emit(
        "model-download-progress",
        DownloadProgress {
            key: key.to_string(),
            phase,
            downloaded,
            total,
        },
    );
}

fn http_agent() -> ureq::Agent {
    // No overall time limit: a model is hundreds of MB and a slow connection
    // is allowed to take its time. Only connecting and the first answer from
    // the server have limits, so a dead connection fails instead of hanging.
    ureq::Agent::config_builder()
        .timeout_connect(Some(Duration::from_secs(20)))
        .timeout_recv_response(Some(Duration::from_secs(60)))
        .build()
        .into()
}

fn explain(error: ureq::Error, what: &str) -> AppError {
    match error {
        ureq::Error::StatusCode(404) => AppError::Io(format!(
            "{what} couldn't be found at its upstream host. Check your connection and try again later, or import a local .onnx file under Settings > Models."
        )),
        other => AppError::Io(format!("Couldn't download {what}: {other}")),
    }
}

fn download_blocking(app: &tauri::AppHandle, key: &str, filename: &str) -> Result<(), AppError> {
    let source = upstream_for_key(key)?;
    emit(app, key, "starting", 0, source.size);

    if CANCEL.load(Ordering::SeqCst) {
        return Err(AppError::Cancelled);
    }

    let dir = downloaded_dir(app)?;
    std::fs::create_dir_all(&dir).map_err(|e| AppError::Io(e.to_string()))?;
    let final_path = dir.join(filename);
    let part_path = dir.join(format!("{filename}.part"));

    let mut response = http_agent()
        .get(source.url)
        .header("User-Agent", "PhotoCraft-Cutout-model-download")
        .call()
        .map_err(|e| explain(e, "the model"))?;
    let mut reader = response.body_mut().with_config().limit(u64::MAX).reader();

    // Everything below must clean up the .part file when it fails.
    let result = (|| -> Result<(), AppError> {
        let mut file = std::fs::File::create(&part_path)
            .map_err(|e| AppError::Io(format!("Couldn't write the model file: {e}")))?;
        let mut hasher = Sha256::new();
        let mut buffer = vec![0u8; 256 * 1024];
        let mut downloaded: u64 = 0;
        let mut last_emit = Instant::now() - Duration::from_secs(1);

        loop {
            if CANCEL.load(Ordering::SeqCst) {
                return Err(AppError::Cancelled);
            }
            let read = reader
                .read(&mut buffer)
                .map_err(|e| AppError::Io(format!("The download was interrupted: {e}")))?;
            if read == 0 {
                break;
            }
            hasher.update(&buffer[..read]);
            file.write_all(&buffer[..read]).map_err(|e| {
                AppError::Io(format!("Couldn't write the model file (is the disk full?): {e}"))
            })?;
            downloaded += read as u64;
            if last_emit.elapsed() >= Duration::from_millis(120) {
                emit(app, key, "downloading", downloaded, source.size);
                last_emit = Instant::now();
            }
        }
        file.flush().map_err(|e| AppError::Io(e.to_string()))?;
        drop(file);

        emit(app, key, "verifying", downloaded, source.size);
        if downloaded != source.size {
            return Err(AppError::Io(format!(
                "The download is incomplete ({downloaded} of {} bytes). Please try again.",
                source.size
            )));
        }
        let actual_sha = format!("{:x}", hasher.finalize());
        if actual_sha != source.sha256 {
            return Err(AppError::Io(
                "The downloaded file is damaged (its checksum doesn't match). Please try again."
                    .into(),
            ));
        }
        Ok(())
    })();

    if let Err(e) = result {
        let _ = std::fs::remove_file(&part_path);
        return Err(e);
    }

    // A model already loaded from an older copy would keep using it.
    inference::forget_model(&final_path);
    let _ = std::fs::remove_file(&final_path);
    std::fs::rename(&part_path, &final_path).map_err(|e| {
        let _ = std::fs::remove_file(&part_path);
        AppError::Io(format!("Couldn't save the model file: {e}"))
    })?;

    emit(app, key, "done", source.size, source.size);
    Ok(())
}

/// The file name a model key is stored under, for the four cutout models and
/// the object eraser.
fn filename_for_key(key: &str) -> Result<&'static str, AppError> {
    if key == ERASER_KEY {
        return Ok(crate::eraser::ERASER_FILE);
    }
    if key == REFINER_KEY {
        return Ok(crate::refiner::REFINER_FILE);
    }
    ModelId::from_key(key)
        .filter(|_| BUNDLED_KEYS.contains(&key))
        .map(|model| model.filename())
        .ok_or_else(|| AppError::Io("Unknown model.".into()))
}

/// Downloads one of the bundled models (key "balanced", "best" or "best-plus")
/// or the object eraser (key "eraser").
/// Progress arrives as `model-download-progress` events.
#[tauri::command]
pub async fn download_model(app: tauri::AppHandle, key: String) -> Result<(), AppError> {
    let filename = filename_for_key(&key)?;

    if BUSY.swap(true, Ordering::SeqCst) {
        return Err(AppError::Io("Another model is already downloading.".into()));
    }
    CANCEL.store(false, Ordering::SeqCst);

    tauri::async_runtime::spawn_blocking(move || {
        let _busy = BusyGuard;
        download_blocking(&app, &key, filename)
    })
    .await
    .map_err(|e| {
        BUSY.store(false, Ordering::SeqCst);
        AppError::Io(format!("download task panicked: {e}"))
    })?
}

/// Stops a running model download.
#[tauri::command]
pub fn cancel_model_download() {
    CANCEL.store(true, Ordering::SeqCst);
}

/// Deletes a model that was downloaded, to free disk space. Models bundled
/// inside the portable folder's `models/` directory are not touched.
#[tauri::command]
pub fn delete_downloaded_model(app: tauri::AppHandle, key: String) -> Result<(), AppError> {
    let filename = filename_for_key(&key)?;
    if let Some(path) = downloaded_file(&app, filename) {
        inference::forget_model(&path);
        std::fs::remove_file(&path).map_err(|e| AppError::Io(e.to_string()))?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn all_supported_keys_have_valid_pinned_upstream_sources() {
        for key in ["fast", "balanced", "best", "best-plus", ERASER_KEY, REFINER_KEY] {
            let src = upstream_for_key(key).expect("every supported key must have an upstream entry");
            assert!(filename_for_key(key).is_ok());
            assert!(src.url.starts_with("https://"), "URL for {key} must use HTTPS");
            assert!(src.size > 1_000_000, "expected size for {key} looks too small");
            assert_eq!(src.sha256.len(), 64, "SHA-256 for {key} must be 64 hex chars");
            assert!(
                src.sha256.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')),
                "SHA-256 for {key} must be lowercase hex"
            );
        }
        assert!(upstream_for_key("unknown").is_err());
    }
}
