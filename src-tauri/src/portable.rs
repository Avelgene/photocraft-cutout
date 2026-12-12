//! Portable directory-local storage for PhotoCraft Cutout.
//!
//! All runtime files — settings, downloaded models, custom `.onnx` models,
//! theme images, preview/result cache, WebView profile (`localStorage`,
//! presets, themes), window geometry, PhotoCraft config/token, and diagnostic
//! logs — live inside a single `data/` folder next to the executable (or next
//! to the `.AppImage` / `.app` bundle). Deleting or moving the folder leaves
//! nothing behind in `%APPDATA%`, `%LOCALAPPDATA%`, or `%TEMP%`.

use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use serde::{Deserialize, Serialize};

static APP_DIR: OnceLock<PathBuf> = OnceLock::new();
static DATA_DIR: OnceLock<PathBuf> = OnceLock::new();

/// Resolves the portable application directory from an executable path and
/// optional `APPIMAGE` environment value.
fn resolve_app_dir_from(exe_path: Option<&Path>, appimage_env: Option<&str>) -> PathBuf {
    // Linux AppImage mounts itself read-only under `/tmp/.mount_*`, while
    // `APPIMAGE` points to the real `.AppImage` file on disk.
    #[cfg(target_os = "linux")]
    if let Some(appimage) = appimage_env.map(str::trim).filter(|s| !s.is_empty()) {
        if let Some(parent) = Path::new(appimage).parent() {
            if !parent.as_os_str().is_empty() {
                return parent.to_path_buf();
            }
        }
    }
    #[cfg(not(target_os = "linux"))]
    let _ = appimage_env;

    if let Some(exe) = exe_path {
        // macOS `.app` bundle: `<parent>/PhotoCraft Cutout.app/Contents/MacOS/<bin>`
        #[cfg(target_os = "macos")]
        if let Some(macos_dir) = exe.parent() {
            if macos_dir.file_name().and_then(|n| n.to_str()) == Some("MacOS") {
                if let Some(contents) = macos_dir.parent() {
                    if contents.file_name().and_then(|n| n.to_str()) == Some("Contents") {
                        if let Some(bundle) = contents.parent() {
                            if bundle.extension().and_then(|e| e.to_str()) == Some("app") {
                                if let Some(bundle_parent) = bundle.parent() {
                                    return bundle_parent.to_path_buf();
                                }
                            }
                        }
                    }
                }
            }
        }

        if let Some(parent) = exe.parent() {
            return parent.to_path_buf();
        }
    }

    std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."))
}

/// Directory containing the portable executable (or `.app` / `.AppImage`).
pub fn app_dir() -> &'static PathBuf {
    APP_DIR.get_or_init(|| {
        let exe = std::env::current_exe().ok();
        let appimage = std::env::var("APPIMAGE").ok();
        resolve_app_dir_from(exe.as_deref(), appimage.as_deref())
    })
}

fn dir_is_writable(dir: &Path) -> bool {
    if std::fs::create_dir_all(dir).is_err() {
        return false;
    }
    let probe = dir.join(format!(".write-probe-{}", std::process::id()));
    match std::fs::write(&probe, b"ok") {
        Ok(()) => {
            let _ = std::fs::remove_file(&probe);
            true
        }
        Err(_) => false,
    }
}

/// Root `data/` directory stored strictly inside the portable folder.
///
/// Hard rule: PhotoCraft Cutout never falls back to `%TEMP%`, `%APPDATA%`, or
/// `%LOCALAPPDATA%` for internal files. Call `ensure_writable_data_dir()` at
/// startup before creating logs or Tauri state.
pub fn data_dir() -> &'static PathBuf {
    DATA_DIR.get_or_init(|| app_dir().join("data"))
}

/// Verifies that `<app_dir>/data` can be created and written to. Returns a
/// user-facing error message if the portable folder is read-only.
pub fn ensure_writable_data_dir() -> Result<(), String> {
    let dir = data_dir();
    if dir_is_writable(dir) {
        return Ok(());
    }
    Err(format!(
        "PhotoCraft Cutout is portable and stores all app files inside its own folder, which is currently read-only:\n\n{}\n\nMove the PhotoCraft Cutout folder to a writable location (such as your Desktop or Documents) and launch it again.",
        app_dir().display()
    ))
}

/// Normalizes lexical `.` and `..` components without requiring the path to
/// exist on disk yet, so `checked_data_path` works before creating new files.
fn normalize_lexical(path: &Path) -> PathBuf {
    use std::path::Component;
    let mut out = PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                if !out.pop() {
                    out.push(comp.as_os_str());
                }
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

/// Ensures an internal app write target stays strictly inside `<app_dir>/data/`.
/// Rejects relative `..` escapes or any path outside the portable data folder.
pub fn checked_data_path(path: &Path) -> Result<PathBuf, String> {
    let root = normalize_lexical(data_dir());
    let candidate = normalize_lexical(path);
    if candidate.starts_with(&root) {
        Ok(candidate)
    } else {
        Err(format!(
            "Refusing to write internal file outside the portable data folder: {}",
            path.display()
        ))
    }
}

/// Checks `path` against `checked_data_path` and creates its directory tree.
pub fn ensure_data_dir_exists(dir: &Path) -> Result<PathBuf, String> {
    let safe = checked_data_path(dir)?;
    std::fs::create_dir_all(&safe).map_err(|e| e.to_string())?;
    Ok(safe)
}

fn subdir(parts: &[&str]) -> PathBuf {
    let mut dir = data_dir().clone();
    for part in parts {
        dir.push(part);
    }
    dir
}

/// Directory for on-demand downloaded built-in/specialty ONNX models (created lazily on download).
pub fn downloaded_models_dir() -> PathBuf {
    subdir(&["models"])
}

/// Directory for user-imported custom `.onnx` models and `models.json` (created lazily on import).
pub fn custom_models_dir() -> PathBuf {
    subdir(&["custom-models"])
}

/// Directory for imported custom theme background pictures (created lazily on import).
pub fn theme_images_dir() -> PathBuf {
    subdir(&["themes", "images"])
}

/// Directory for session cutout result PNGs, touch-up snapshots, and pasted images (created lazily on write).
pub fn results_cache_dir() -> PathBuf {
    subdir(&["cache", "results"])
}

/// Directory for the WebView user data profile (`localStorage`, presets, themes).
pub fn webview_dir() -> PathBuf {
    let dir = subdir(&["webview"]);
    let _ = ensure_data_dir_exists(&dir);
    dir
}

/// Fallback folder if no PhotoCraft plug-ins folder exists on disk (created lazily on install).
pub fn plugins_fallback_dir() -> PathBuf {
    subdir(&["photocraft-plugins"])
}

/// PhotoCraft companion settings file (`data/photocraft.json`).
pub fn photocraft_config_path() -> PathBuf {
    data_dir().join("photocraft.json")
}

/// Managed PhotoCraft HMAC-SHA256 control token (`data/photocraft-control.token`).
pub fn photocraft_token_path() -> PathBuf {
    data_dir().join("photocraft-control.token")
}

/// Saved window geometry (`data/window-state.json`).
pub fn window_state_path() -> PathBuf {
    data_dir().join("window-state.json")
}

/// Session startup & performance log (`data/cutout-perf.log`).
pub fn perf_log_path() -> PathBuf {
    data_dir().join("cutout-perf.log")
}

/// Removes ephemeral preview/result cache files left over from a previous run
/// so the portable folder never grows unbounded over time.
pub fn cleanup_session_cache() {
    let cache_dir = data_dir().join("cache");
    if cache_dir.is_dir() {
        let _ = std::fs::remove_dir_all(&cache_dir);
    }
}

// ---------- Portable Window State ----------

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct SavedWindowState {
    pub width: u32,
    pub height: u32,
    pub x: i32,
    pub y: i32,
    pub maximized: bool,
}

pub fn load_window_state() -> Option<SavedWindowState> {
    let raw = std::fs::read_to_string(window_state_path()).ok()?;
    let state: SavedWindowState = serde_json::from_str(&raw).ok()?;
    if state.width < 400 || state.height < 300 || state.width > 16_000 || state.height > 16_000 {
        return None;
    }
    Some(state)
}

pub fn save_window_state(state: &SavedWindowState) {
    if let (Ok(json), Ok(path)) = (
        serde_json::to_string_pretty(state),
        checked_data_path(&window_state_path()),
    ) {
        let _ = std::fs::write(path, json);
    }
}

/// Applies saved window geometry if it falls on at least one currently attached
/// monitor (preventing off-screen windows when moving the portable folder to a
/// different PC or disconnecting a secondary display).
pub fn restore_window_geometry(window: &tauri::WebviewWindow) {
    let Some(state) = load_window_state() else {
        return;
    };

    let mut on_screen = false;
    if let Ok(monitors) = window.available_monitors() {
        for m in monitors {
            let pos = m.position();
            let size = m.size();
            let left = pos.x;
            let top = pos.y;
            let right = pos.x + size.width as i32;
            let bottom = pos.y + size.height as i32;
            let cx = state.x + (state.width as i32) / 2;
            let cy = state.y + 40;
            if cx >= left && cx < right && cy >= top && cy < bottom {
                on_screen = true;
                break;
            }
        }
    }

    let _ = window.set_size(tauri::Size::Physical(tauri::PhysicalSize::new(
        state.width,
        state.height,
    )));
    if on_screen {
        let _ = window.set_position(tauri::Position::Physical(tauri::PhysicalPosition::new(
            state.x, state.y,
        )));
    }
    if state.maximized {
        let _ = window.maximize();
    }
}

/// Captures the current window bounds into `data/window-state.json`.
pub fn record_window_geometry(window: &tauri::Window) {
    if window.is_minimized().unwrap_or(false) {
        return;
    }
    let maximized = window.is_maximized().unwrap_or(false);
    // When maximized, preserve the previous non-maximized size/position if we have one.
    if maximized {
        let mut prev = load_window_state().unwrap_or(SavedWindowState {
            width: 1180,
            height: 780,
            x: 100,
            y: 100,
            maximized: true,
        });
        prev.maximized = true;
        save_window_state(&prev);
        return;
    }

    let Ok(size) = window.inner_size() else {
        return;
    };
    let Ok(pos) = window.outer_position() else {
        return;
    };
    if size.width < 400 || size.height < 300 {
        return;
    }
    save_window_state(&SavedWindowState {
        width: size.width,
        height: size.height,
        x: pos.x,
        y: pos.y,
        maximized: false,
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_exe_parent_directory() {
        let exe = Path::new("/apps/PhotoCraft-Cutout/PhotoCraft-Cutout.exe");
        let resolved = resolve_app_dir_from(Some(exe), None);
        assert_eq!(resolved, PathBuf::from("/apps/PhotoCraft-Cutout"));
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn prefers_appimage_parent_directory_on_linux() {
        let exe = Path::new("/tmp/.mount_Cutout123/usr/bin/bgremover");
        let appimage = "/home/user/Portable/PhotoCraft-Cutout.AppImage";
        let resolved = resolve_app_dir_from(Some(exe), Some(appimage));
        assert_eq!(resolved, PathBuf::from("/home/user/Portable"));
    }

    #[test]
    fn portable_subdirectories_all_live_under_data_dir() {
        let root = data_dir();
        assert!(downloaded_models_dir().starts_with(root));
        assert!(custom_models_dir().starts_with(root));
        assert!(theme_images_dir().starts_with(root));
        assert!(results_cache_dir().starts_with(root));
        assert!(webview_dir().starts_with(root));
        assert!(photocraft_config_path().starts_with(root));
        assert!(photocraft_token_path().starts_with(root));
        assert!(window_state_path().starts_with(root));
        assert!(perf_log_path().starts_with(root));
    }

    #[test]
    fn checked_data_path_rejects_paths_outside_data_dir() {
        let inside = data_dir().join("cache").join("results").join("out.png");
        assert!(checked_data_path(&inside).is_ok());

        let escaped = data_dir().join("..").join("outside.txt");
        assert!(checked_data_path(&escaped).is_err());

        let external = std::env::temp_dir().join("leak.txt");
        assert!(checked_data_path(&external).is_err());
    }
}
