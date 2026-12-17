//! On-demand model downloads directly from upstream sources.
//!
//! Portable Lite ships only the Fast model, and optional models such as
//! Object Eraser (LaMa) are downloaded on demand. When the user clicks
//! Download in Settings > System, the app streams the file directly from its
//! upstream Hugging Face or GitHub source into a `.part` file with progress,
//! verifies the exact byte size and SHA-256 checksum, and only then moves it
//! into `data/models/`. A failed, cancelled, or corrupted download never
//! leaves a partial file behind.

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
/// the cutout models (and listed with them in Settings > System).
pub const ERASER_KEY: &str = "eraser";

/// The SAM 2.1 Tiny single-subject video tracker (Apache-2.0), stored as a
/// 6-file bundle inside `data/models/sam2.1-tiny/`.
pub const VIDEO_TRACKER_KEY: &str = "video-tracker";
pub const VIDEO_TRACKER_DIR: &str = "sam2.1-tiny";

struct UpstreamModel {
    key: &'static str,
    url: &'static str,
    size: u64,
    sha256: &'static str,
}

pub struct UpstreamBundleFile {
    pub filename: &'static str,
    pub url: &'static str,
    pub size: u64,
    pub sha256: &'static str,
}

/// Pinned upstream files for SAM 2.1 Hiera-Tiny full video tracking pipeline
/// (`square-zero-labs/sam2.1-tiny-video-onnx`, Apache-2.0).
pub const VIDEO_TRACKER_FILES: &[UpstreamBundleFile] = &[
    UpstreamBundleFile {
        filename: "constants.json",
        url: "https://huggingface.co/square-zero-labs/sam2.1-tiny-video-onnx/resolve/main/constants.json",
        size: 9_922,
        sha256: "172edc70e892aab0aef6caedf97b8e4091fbf6c5d26dac5fd9ea69d093d927d3",
    },
    UpstreamBundleFile {
        filename: "pointer_tpos.onnx",
        url: "https://huggingface.co/square-zero-labs/sam2.1-tiny-video-onnx/resolve/main/onnx/pointer_tpos.onnx",
        size: 67_289,
        sha256: "7e71df1d75dba09bc18dd4ae745c2a2cceebdd14d84eadea2fe65d0205f101fc",
    },
    UpstreamBundleFile {
        filename: "memory_encoder.onnx",
        url: "https://huggingface.co/square-zero-labs/sam2.1-tiny-video-onnx/resolve/main/onnx/memory_encoder.onnx",
        size: 5_616_496,
        sha256: "580d246c109de88838f600ba7c1c0d03d1fe267f7641b06f8c88c5f0dc5834cd",
    },
    UpstreamBundleFile {
        filename: "mask_decoder.onnx",
        url: "https://huggingface.co/square-zero-labs/sam2.1-tiny-video-onnx/resolve/main/onnx/mask_decoder.onnx",
        size: 17_794_355,
        sha256: "0461896de3db00936fe1643506f129d71cb6d5d2ae15754811756b7ea1b070c6",
    },
    UpstreamBundleFile {
        filename: "memory_attention.onnx",
        url: "https://huggingface.co/square-zero-labs/sam2.1-tiny-video-onnx/resolve/main/onnx/memory_attention.onnx",
        size: 32_259_165,
        sha256: "791e648ce8f5ef91ad00ba06e83066ff261ae5a645f0b042b4f46a89fd054baf",
    },
    UpstreamBundleFile {
        filename: "vision_encoder.onnx",
        url: "https://huggingface.co/square-zero-labs/sam2.1-tiny-video-onnx/resolve/main/onnx/vision_encoder.onnx",
        size: 134_335_567,
        sha256: "aa7a8542942f042e235a993a1ab0ccf5f049918500577802a7f10ec1b39bb873",
    },
];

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

/// Folder where the downloaded SAM 2.1 Tiny video tracker bundle lives.
pub fn video_tracker_dir() -> PathBuf {
    crate::portable::downloaded_models_dir().join(VIDEO_TRACKER_DIR)
}

/// True when all 6 files of the SAM 2.1 Tiny bundle are present on disk.
pub fn video_tracker_installed_in(dir: &std::path::Path) -> bool {
    VIDEO_TRACKER_FILES
        .iter()
        .all(|f| dir.join(f.filename).exists())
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
    let vt_dir = video_tracker_dir();
    let vt_downloaded = video_tracker_installed_in(&vt_dir);
    let vt_installed = vt_downloaded
        || video_tracker_installed_in(&crate::portable::app_dir().join("models").join(VIDEO_TRACKER_DIR));
    list.push(BundledModelStatus {
        key: VIDEO_TRACKER_KEY.to_string(),
        installed: vt_installed,
        downloaded: vt_downloaded,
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
            "{what} couldn't be found at its upstream host. Check your connection and try again later."
        )),
        other => AppError::Io(format!("Couldn't download {what}: {other}")),
    }
}

fn download_one_file(
    app: &tauri::AppHandle,
    key: &str,
    url: &str,
    expected_size: u64,
    expected_sha256: &str,
    final_path: &std::path::Path,
    base_offset: u64,
    grand_total: u64,
) -> Result<(), AppError> {
    if CANCEL.load(Ordering::SeqCst) {
        return Err(AppError::Cancelled);
    }

    let part_path = final_path.with_extension(format!(
        "{}.part",
        final_path
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("bin")
    ));

    let mut response = http_agent()
        .get(url)
        .header("User-Agent", "PhotoCraft-Cutout-model-download")
        .call()
        .map_err(|e| explain(e, "the model"))?;
    let mut reader = response.body_mut().with_config().limit(u64::MAX).reader();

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
                emit(app, key, "downloading", base_offset + downloaded, grand_total);
                last_emit = Instant::now();
            }
        }
        file.flush().map_err(|e| AppError::Io(e.to_string()))?;
        drop(file);

        emit(app, key, "verifying", base_offset + downloaded, grand_total);
        if downloaded != expected_size {
            return Err(AppError::Io(format!(
                "The download is incomplete ({downloaded} of {expected_size} bytes). Please try again."
            )));
        }
        let actual_sha = format!("{:x}", hasher.finalize());
        if actual_sha != expected_sha256 {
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

    inference::forget_model(final_path);
    let _ = std::fs::remove_file(final_path);
    std::fs::rename(&part_path, final_path).map_err(|e| {
        let _ = std::fs::remove_file(&part_path);
        AppError::Io(format!("Couldn't save the model file: {e}"))
    })?;

    Ok(())
}

fn download_blocking(app: &tauri::AppHandle, key: &str, filename: &str) -> Result<(), AppError> {
    let source = upstream_for_key(key)?;
    emit(app, key, "starting", 0, source.size);

    let dir = crate::portable::ensure_data_dir_exists(&downloaded_dir(app)?).map_err(AppError::Io)?;
    let final_path = dir.join(filename);
    download_one_file(
        app,
        key,
        source.url,
        source.size,
        source.sha256,
        &final_path,
        0,
        source.size,
    )?;

    emit(app, key, "done", source.size, source.size);
    Ok(())
}

fn download_video_tracker_blocking(app: &tauri::AppHandle) -> Result<(), AppError> {
    let grand_total: u64 = VIDEO_TRACKER_FILES.iter().map(|f| f.size).sum();
    emit(app, VIDEO_TRACKER_KEY, "starting", 0, grand_total);

    let dir = crate::portable::ensure_data_dir_exists(&video_tracker_dir()).map_err(AppError::Io)?;
    crate::video::unload_sessions();

    let mut completed: u64 = 0;
    for entry in VIDEO_TRACKER_FILES {
        let dest = dir.join(entry.filename);
        // Reuse any already-verified file from an interrupted previous download.
        if let Ok(meta) = std::fs::metadata(&dest) {
            if meta.len() == entry.size {
                if let Ok(bytes) = std::fs::read(&dest) {
                    let sha = format!("{:x}", Sha256::digest(&bytes));
                    if sha == entry.sha256 {
                        completed += entry.size;
                        emit(app, VIDEO_TRACKER_KEY, "downloading", completed, grand_total);
                        continue;
                    }
                }
            }
        }
        download_one_file(
            app,
            VIDEO_TRACKER_KEY,
            entry.url,
            entry.size,
            entry.sha256,
            &dest,
            completed,
            grand_total,
        )?;
        completed += entry.size;
    }

    emit(app, VIDEO_TRACKER_KEY, "done", grand_total, grand_total);
    Ok(())
}

/// The file name a model key is stored under, for the four cutout models and
/// the object eraser.
fn filename_for_key(key: &str) -> Result<&'static str, AppError> {
    if key == ERASER_KEY {
        return Ok(crate::eraser::ERASER_FILE);
    }
    ModelId::from_key(key)
        .filter(|_| BUNDLED_KEYS.contains(&key))
        .map(|model| model.filename())
        .ok_or_else(|| AppError::Io("Unknown model.".into()))
}

/// Downloads one of the bundled models (key "balanced", "best" or "best-plus"),
/// the object eraser (key "eraser"), or the SAM 2.1 video tracker (key "video-tracker").
/// Progress arrives as `model-download-progress` events.
#[tauri::command]
pub async fn download_model(app: tauri::AppHandle, key: String) -> Result<(), AppError> {
    let is_video_tracker = key == VIDEO_TRACKER_KEY;
    let filename = if is_video_tracker {
        None
    } else {
        Some(filename_for_key(&key)?)
    };

    if BUSY.swap(true, Ordering::SeqCst) {
        return Err(AppError::Io("Another model is already downloading.".into()));
    }
    CANCEL.store(false, Ordering::SeqCst);

    tauri::async_runtime::spawn_blocking(move || {
        let _busy = BusyGuard;
        if is_video_tracker {
            download_video_tracker_blocking(&app)
        } else {
            download_blocking(&app, &key, filename.unwrap())
        }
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
    if key == VIDEO_TRACKER_KEY {
        crate::video::unload_sessions();
        let dir = video_tracker_dir();
        if dir.exists() {
            std::fs::remove_dir_all(&dir).map_err(|e| AppError::Io(e.to_string()))?;
        }
        return Ok(());
    }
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
        for key in ["fast", "balanced", "best", "best-plus", ERASER_KEY] {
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
        for f in VIDEO_TRACKER_FILES {
            assert!(f.url.starts_with("https://"), "URL for {} must use HTTPS", f.filename);
            assert!(f.size > 1_000, "expected size for {} looks too small", f.filename);
            assert_eq!(f.sha256.len(), 64, "SHA-256 for {} must be 64 hex chars", f.filename);
            assert!(
                f.sha256.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')),
                "SHA-256 for {} must be lowercase hex",
                f.filename
            );
        }
        assert!(upstream_for_key("unknown").is_err());
    }
}
