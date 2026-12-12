//! PhotoCraft integration over PhotoCraft's loopback JSON-lines control channel.
//!
//! Design goals:
//! - **Model-agnostic**: works with whichever Cutout model is currently active
//!   (BiRefNet Full, BiRefNet Lite, IS-Net, U²-Net, or any custom `.onnx` model).
//! - **Zero-config discovery**: reads PhotoCraft's `agent-connection.json` and
//!   `agent-control.token` when available, or launches PhotoCraft directly with
//!   `--control` and a managed 256-bit control token.
//! - **In-menu triggers**: embeds three tiny (~550 B) ABI v1 `.wasm` plug-ins
//!   (`Cutout: Mask`, `Cutout: Cutout Layer`, `Cutout: Open in Editor`) that
//!   appear directly under `Filter › Plug-ins` in PhotoCraft.

use std::borrow::Cow;
use std::io::{BufRead, BufReader, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::Duration;

use base64::Engine as _;
use hmac::{Hmac, Mac};
use image::RgbaImage;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::Sha256;
use tauri::{Emitter, Manager};

use crate::{image_ops, AppError};

type HmacSha256 = Hmac<Sha256>;

pub const DEFAULT_PORT: u16 = 18492;

pub const TRIGGER_MASK_NAME: &str = "Cutout: Mask";
pub const TRIGGER_LAYER_NAME: &str = "Cutout: Cutout Layer";
pub const TRIGGER_EDITOR_NAME: &str = "Cutout: Open in Editor";

pub const PLUGIN_MASK_ID: &str = "com.photocraftcutout.mask";
pub const PLUGIN_LAYER_ID: &str = "com.photocraftcutout.layer";
pub const PLUGIN_EDITOR_ID: &str = "com.photocraftcutout.editor";

const WASM_MASK: &[u8] = include_bytes!("../photocraft-plugins/cutout-mask.wasm");
const WASM_LAYER: &[u8] = include_bytes!("../photocraft-plugins/cutout-layer.wasm");
const WASM_EDITOR: &[u8] = include_bytes!("../photocraft-plugins/cutout-editor.wasm");

const BUNDLED_WASMS: [(&str, &str, &str, &[u8]); 3] = [
    ("cutout-mask.wasm", PLUGIN_MASK_ID, TRIGGER_MASK_NAME, WASM_MASK),
    ("cutout-layer.wasm", PLUGIN_LAYER_ID, TRIGGER_LAYER_NAME, WASM_LAYER),
    ("cutout-editor.wasm", PLUGIN_EDITOR_ID, TRIGGER_EDITOR_NAME, WASM_EDITOR),
];

const CONNECT_TIMEOUT: Duration = Duration::from_secs(2);
const RPC_TIMEOUT: Duration = Duration::from_secs(30);

static REQUEST_COUNTER: AtomicU64 = AtomicU64::new(1);
static WATCHER_STARTED: AtomicBool = AtomicBool::new(false);
static BUSY_ROUNDTRIP: AtomicBool = AtomicBool::new(false);

struct BusyGuard;

impl BusyGuard {
    fn acquire() -> Option<Self> {
        BUSY_ROUNDTRIP
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .ok()
            .map(|_| Self)
    }
}

impl Drop for BusyGuard {
    fn drop(&mut self) {
        BUSY_ROUNDTRIP.store(false, Ordering::SeqCst);
    }
}

// ---------- Configuration ----------

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PhotoCraftConfig {
    /// Optional explicit path to `photocraft.exe` / `PhotoCraft`.
    pub exe_path: Option<String>,
    /// Control port used when launching PhotoCraft or falling back from auto-discovery.
    pub port: u16,
    /// Optional explicit control token file path.
    pub token_file: Option<String>,
    /// Optional custom Plug-ins folder chosen by the user for `.wasm` installation.
    #[serde(default)]
    pub plugins_dir: Option<String>,
    /// Keep PhotoCraft Cutout idling in the system tray when the window is closed so
    /// PhotoCraft's `Filter › Plug-ins › Cutout: …` items keep responding.
    #[serde(default)]
    pub minimize_to_tray: bool,
    /// Hide the original layer when sending back a new transparent cutout layer.
    #[serde(default = "default_true")]
    pub hide_source_on_cutout: bool,
    /// Automatically live-install the 3 `.wasm` menu triggers when connected.
    #[serde(default = "default_true")]
    pub auto_install_menu_plugins: bool,
    /// Set once the user completes or skips the first-launch Welcome setup.
    #[serde(default)]
    pub onboarding_completed: bool,
}

fn default_true() -> bool {
    true
}

impl Default for PhotoCraftConfig {
    fn default() -> Self {
        Self {
            exe_path: None,
            port: DEFAULT_PORT,
            token_file: None,
            plugins_dir: None,
            minimize_to_tray: false,
            hide_source_on_cutout: true,
            auto_install_menu_plugins: true,
            onboarding_completed: false,
        }
    }
}

static CACHED_CONFIG: Mutex<Option<PhotoCraftConfig>> = Mutex::new(None);

fn config_file_path(_app: &tauri::AppHandle) -> Result<PathBuf, AppError> {
    Ok(crate::portable::photocraft_config_path())
}

pub fn load_config(app: &tauri::AppHandle) -> PhotoCraftConfig {
    if let Ok(guard) = CACHED_CONFIG.lock() {
        if let Some(cfg) = guard.as_ref() {
            return cfg.clone();
        }
    }
    let cfg = config_file_path(app)
        .ok()
        .and_then(|p| std::fs::read_to_string(p).ok())
        .and_then(|s| serde_json::from_str::<PhotoCraftConfig>(&s).ok())
        .unwrap_or_default();
    if let Ok(mut guard) = CACHED_CONFIG.lock() {
        *guard = Some(cfg.clone());
    }
    cfg
}

pub fn save_config(app: &tauri::AppHandle, cfg: &PhotoCraftConfig) -> Result<(), AppError> {
    let path = crate::portable::checked_data_path(&config_file_path(app)?).map_err(AppError::Io)?;
    let text = serde_json::to_string_pretty(cfg).map_err(|e| AppError::Io(e.to_string()))?;
    std::fs::write(&path, text).map_err(|e| AppError::Io(e.to_string()))?;
    if let Ok(mut guard) = CACHED_CONFIG.lock() {
        *guard = Some(cfg.clone());
    }
    Ok(())
}

pub fn minimize_to_tray_enabled(app: &tauri::AppHandle) -> bool {
    load_config(app).minimize_to_tray
}

fn managed_token_path(_app: &tauri::AppHandle) -> Result<PathBuf, AppError> {
    Ok(crate::portable::photocraft_token_path())
}

fn generate_hex_token(byte_len: usize) -> Result<String, AppError> {
    let mut buf = vec![0u8; byte_len];
    getrandom::getrandom(&mut buf)
        .map_err(|e| AppError::Io(format!("couldn't generate random token: {e}")))?;
    Ok(bytes_to_lower_hex(&buf))
}

fn bytes_to_lower_hex(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

fn ensure_managed_token(app: &tauri::AppHandle) -> Result<(PathBuf, String), AppError> {
    let path = crate::portable::checked_data_path(&managed_token_path(app)?).map_err(AppError::Io)?;
    if let Ok(existing) = std::fs::read_to_string(&path) {
        let trimmed = existing.trim().to_lowercase();
        if trimmed.len() == 64 && trimmed.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Ok((path, trimmed));
        }
    }
    let token = generate_hex_token(32)?;
    std::fs::write(&path, format!("{token}\n"))
        .map_err(|e| AppError::Io(format!("couldn't write control token file: {e}")))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600));
    }
    Ok((path, token))
}

// ---------- Endpoint & Executable Discovery ----------

#[derive(Debug, Clone)]
pub struct ControlEndpoint {
    pub port: u16,
    pub token: Option<String>,
    pub source: &'static str,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AgentConnectionFile {
    port: u16,
    token_file: Option<String>,
}

fn candidate_photocraft_config_dirs(cfg: &PhotoCraftConfig) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if let Ok(custom) = std::env::var("PHOTOCRAFT_CONFIG_DIR") {
        let trimmed = custom.trim();
        if !trimmed.is_empty() {
            dirs.push(PathBuf::from(trimmed));
        }
    }
    if let Some(exe) = &cfg.exe_path {
        if let Some(parent) = Path::new(exe).parent() {
            dirs.push(parent.join("PhotoCraftData"));
        }
    }
    #[cfg(windows)]
    {
        if let Ok(appdata) = std::env::var("APPDATA") {
            dirs.push(PathBuf::from(appdata).join("Photocraft"));
        }
    }
    #[cfg(target_os = "macos")]
    {
        if let Ok(home) = std::env::var("HOME") {
            dirs.push(
                PathBuf::from(home)
                    .join("Library")
                    .join("Application Support")
                    .join("Photocraft"),
            );
        }
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        if let Ok(xdg) = std::env::var("XDG_CONFIG_HOME") {
            if !xdg.trim().is_empty() {
                dirs.push(PathBuf::from(xdg).join("photocraft"));
            }
        }
        if let Ok(home) = std::env::var("HOME") {
            dirs.push(PathBuf::from(home).join(".config").join("photocraft"));
        }
    }
    dirs
}

fn read_token_file(path: &Path) -> Option<String> {
    let raw = std::fs::read_to_string(path).ok()?;
    let trimmed = raw.trim().to_string();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed)
    }
}

fn resolve_endpoints(app: &tauri::AppHandle, cfg: &PhotoCraftConfig) -> Vec<ControlEndpoint> {
    let mut endpoints = Vec::new();

    // 1. Explicit environment variables.
    if let Ok(port_str) = std::env::var("PHOTOCRAFT_CONTROL_PORT") {
        if let Ok(port) = port_str.trim().parse::<u16>() {
            if port > 0 {
                let token = std::env::var("PHOTOCRAFT_CONTROL_TOKEN")
                    .ok()
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
                    .or_else(|| {
                        std::env::var("PHOTOCRAFT_CONTROL_TOKEN_FILE")
                            .ok()
                            .and_then(|p| read_token_file(Path::new(p.trim())))
                    });
                endpoints.push(ControlEndpoint {
                    port,
                    token,
                    source: "environment",
                });
            }
        }
    }

    // 2. PhotoCraft's published agent-connection.json (native launcher / AI integrations).
    for dir in candidate_photocraft_config_dirs(cfg) {
        let conn_path = dir.join("agent-connection.json");
        if let Ok(text) = std::fs::read_to_string(&conn_path) {
            if let Ok(parsed) = serde_json::from_str::<AgentConnectionFile>(&text) {
                if parsed.port > 0 {
                    let token = parsed
                        .token_file
                        .as_deref()
                        .and_then(|p| read_token_file(Path::new(p)))
                        .or_else(|| read_token_file(&dir.join("agent-control.token")));
                    endpoints.push(ControlEndpoint {
                        port: parsed.port,
                        token,
                        source: "agent-connection.json",
                    });
                }
            }
        }
    }

    // 3. Configured port + explicit or managed token file (used by 1-click Launch PhotoCraft).
    let configured_port = if cfg.port > 0 { cfg.port } else { DEFAULT_PORT };
    let managed_token = cfg
        .token_file
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .and_then(|p| read_token_file(Path::new(p)))
        .or_else(|| managed_token_path(app).ok().and_then(|p| read_token_file(&p)));

    if !endpoints.iter().any(|e| e.port == configured_port) {
        endpoints.push(ControlEndpoint {
            port: configured_port,
            token: managed_token,
            source: "configured",
        });
    }

    endpoints
}

pub fn find_photocraft_exe(configured: Option<&str>) -> Option<PathBuf> {
    if let Some(p) = configured.map(str::trim).filter(|s| !s.is_empty()) {
        let path = PathBuf::from(p);
        if path.is_file() {
            return Some(path);
        }
    }

    let mut candidates: Vec<PathBuf> = Vec::new();
    #[cfg(windows)]
    {
        if let Ok(local) = std::env::var("LOCALAPPDATA") {
            let local = PathBuf::from(local);
            candidates.push(local.join("Programs").join("PhotoCraft").join("photocraft.exe"));
            candidates.push(local.join("Programs").join("Photocraft").join("photocraft.exe"));
            candidates.push(local.join("ArtCraft").join("apps").join("photocraft").join("photocraft.exe"));
            candidates.push(local.join("PhotoCraft").join("photocraft.exe"));
        }
        if let Ok(pf) = std::env::var("ProgramFiles") {
            let pf = PathBuf::from(pf);
            candidates.push(pf.join("PhotoCraft").join("photocraft.exe"));
            candidates.push(pf.join("ArtCraft").join("PhotoCraft").join("photocraft.exe"));
        }
    }
    #[cfg(target_os = "macos")]
    {
        candidates.push(PathBuf::from(
            "/Applications/PhotoCraft.app/Contents/MacOS/PhotoCraft",
        ));
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        candidates.push(PathBuf::from("/usr/local/bin/photocraft"));
        candidates.push(PathBuf::from("/usr/bin/photocraft"));
    }

    for candidate in candidates {
        if candidate.is_file() {
            return Some(candidate);
        }
    }

    // Check PATH.
    if let Ok(path_var) = std::env::var("PATH") {
        let exe_name = if cfg!(windows) {
            "photocraft.exe"
        } else {
            "photocraft"
        };
        for dir in std::env::split_paths(&path_var) {
            let full = dir.join(exe_name);
            if full.is_file() {
                return Some(full);
            }
        }
    }

    None
}

// ---------- Control Protocol Client ----------

pub fn compute_challenge_proof(
    token: &str,
    label: &str,
    client_nonce: &str,
    server_nonce: &str,
) -> Result<String, AppError> {
    let mut mac = HmacSha256::new_from_slice(token.as_bytes())
        .map_err(|e| AppError::Io(format!("invalid control token for HMAC: {e}")))?;
    let payload = format!("{label}\n{client_nonce}\n{server_nonce}");
    mac.update(payload.as_bytes());
    let bytes = mac.finalize().into_bytes();
    Ok(bytes_to_lower_hex(&bytes))
}

#[derive(Deserialize)]
struct RpcResponse {
    id: Option<u64>,
    ok: bool,
    #[serde(default)]
    result: Value,
    error: Option<Value>,
}

pub struct PcClient {
    reader: BufReader<TcpStream>,
    writer: TcpStream,
}

impl PcClient {
    pub fn connect(port: u16, token: Option<&str>) -> Result<Self, AppError> {
        let addr: SocketAddr = ([127, 0, 0, 1], port).into();
        let stream = TcpStream::connect_timeout(&addr, CONNECT_TIMEOUT)
            .map_err(|e| AppError::Io(format!("Could not connect to PhotoCraft on port {port}: {e}")))?;
        stream
            .set_read_timeout(Some(RPC_TIMEOUT))
            .map_err(|e| AppError::Io(e.to_string()))?;
        stream
            .set_write_timeout(Some(RPC_TIMEOUT))
            .map_err(|e| AppError::Io(e.to_string()))?;
        let writer = stream
            .try_clone()
            .map_err(|e| AppError::Io(format!("socket clone failed: {e}")))?;
        let mut client = Self {
            reader: BufReader::new(stream),
            writer,
        };

        if let Some(tok) = token.map(str::trim).filter(|s| !s.is_empty()) {
            client.authenticate(tok)?;
        }

        Ok(client)
    }

    fn send_raw(&mut self, method: &str, params: Value) -> Result<RpcResponse, AppError> {
        let id = REQUEST_COUNTER.fetch_add(1, Ordering::SeqCst);
        let req = json!({
            "id": id,
            "method": method,
            "params": params,
        });
        let mut line = serde_json::to_string(&req).map_err(|e| AppError::Io(e.to_string()))?;
        line.push('\n');

        self.writer
            .write_all(line.as_bytes())
            .and_then(|_| self.writer.flush())
            .map_err(|e| AppError::Io(format!("PhotoCraft socket write failed: {e}")))?;

        let mut resp_line = String::new();
        let n = self
            .reader
            .read_line(&mut resp_line)
            .map_err(|e| AppError::Io(format!("PhotoCraft socket read failed: {e}")))?;
        if n == 0 {
            return Err(AppError::Io(
                "PhotoCraft closed the control connection (authentication may have failed).".into(),
            ));
        }

        let resp: RpcResponse = serde_json::from_str(&resp_line).map_err(|e| {
            AppError::Io(format!("Invalid JSON from PhotoCraft: {e} ({resp_line})"))
        })?;
        if resp.id != Some(id) {
            return Err(AppError::Io(format!(
                "Mismatched PhotoCraft response id (expected {id}, got {:?})",
                resp.id
            )));
        }
        Ok(resp)
    }

    fn authenticate(&mut self, token: &str) -> Result<(), AppError> {
        // Prefer PhotoCraft's official HMAC-SHA256 challenge-response protocol
        // so the raw token is never sent to an unverified listener.
        let client_nonce = generate_hex_token(32)?;
        let challenge = self.send_raw("auth.challenge", json!({ "clientNonce": client_nonce }));

        if let Ok(resp) = challenge {
            if resp.ok {
                let server_nonce = resp
                    .result
                    .get("serverNonce")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| AppError::Io("PhotoCraft auth.challenge missing serverNonce".into()))?;
                let server_proof = resp
                    .result
                    .get("serverProof")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| AppError::Io("PhotoCraft auth.challenge missing serverProof".into()))?;

                let expected_server = compute_challenge_proof(
                    token,
                    "photocraft-control-v1 server",
                    &client_nonce,
                    server_nonce,
                )?;
                if !constant_time_eq(server_proof.as_bytes(), expected_server.as_bytes()) {
                    return Err(AppError::Io(
                        "PhotoCraft serverProof did not match the control token.".into(),
                    ));
                }

                let client_proof = compute_challenge_proof(
                    token,
                    "photocraft-control-v1 client",
                    &client_nonce,
                    server_nonce,
                )?;
                let auth_resp = self.send_raw("auth", json!({ "proof": client_proof }))?;
                if !auth_resp.ok {
                    let msg = auth_resp
                        .error
                        .map(|v| v.to_string())
                        .unwrap_or_else(|| "authentication rejected".into());
                    return Err(AppError::Io(format!("PhotoCraft auth failed: {msg}")));
                }
                return Ok(());
            }
        }

        // Fallback for older PhotoCraft builds that accept direct token auth.
        let auth_resp = self.send_raw("auth", json!({ "token": token }))?;
        if !auth_resp.ok {
            let msg = auth_resp
                .error
                .map(|v| v.to_string())
                .unwrap_or_else(|| "authentication rejected".into());
            return Err(AppError::Io(format!("PhotoCraft auth failed: {msg}")));
        }
        Ok(())
    }

    pub fn call(&mut self, method: &str, params: Value) -> Result<Value, AppError> {
        let resp = self.send_raw(method, params)?;
        if !resp.ok {
            let msg = resp
                .error
                .map(|v| v.to_string())
                .unwrap_or_else(|| "command failed".into());
            return Err(AppError::Io(format!("PhotoCraft error: {msg}")));
        }
        Ok(resp.result)
    }

    pub fn execute_command(&mut self, command: &str, params: Value) -> Result<Value, AppError> {
        self.call(
            "engine.execute",
            json!({
                "command": command,
                "params": params,
            }),
        )
    }

    pub fn inspect_document(&mut self) -> Result<Option<ParsedDocument>, AppError> {
        let val = self.execute_command("document.inspect", json!({}))?;
        Ok(parse_document_inspect(&val))
    }
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ParsedDocument {
    pub name: String,
    pub width: u32,
    pub height: u32,
    pub revision: u64,
    pub active_layer_id: Option<u64>,
    pub active_layer_name: Option<String>,
    pub active_layer_bounds: Option<[i32; 4]>,
    pub has_selection: bool,
    pub latest_history_name: Option<String>,
}

fn find_layer_in_tree<'a>(layers: &'a [Value], target_id: u64) -> Option<&'a Value> {
    for layer in layers {
        if layer.get("id").and_then(|v| v.as_u64()) == Some(target_id) {
            return Some(layer);
        }
        if let Some(children) = layer.get("children").and_then(|v| v.as_array()) {
            if let Some(found) = find_layer_in_tree(children, target_id) {
                return Some(found);
            }
        }
    }
    None
}

fn extract_latest_history_name(inspect: &Value) -> Option<String> {
    let history = inspect.get("history")?;

    // Format A: array of entries (strings or objects with `name` / `label`),
    // optionally with a sibling `historyIndex` / `currentIndex`.
    if let Some(arr) = history.as_array() {
        if arr.is_empty() {
            return None;
        }
        let idx = inspect
            .get("historyIndex")
            .or_else(|| inspect.get("historyCursor"))
            .and_then(|v| v.as_u64())
            .map(|i| (i as usize).min(arr.len() - 1))
            .unwrap_or(arr.len() - 1);
        return history_entry_name(&arr[idx]);
    }

    // Format B: object `{ entries | states: [...], current | index | cursor: N }`.
    if let Some(obj) = history.as_object() {
        let arr = obj
            .get("entries")
            .or_else(|| obj.get("states"))
            .and_then(|v| v.as_array())?;
        if arr.is_empty() {
            return None;
        }
        let idx = obj
            .get("current")
            .or_else(|| obj.get("index"))
            .or_else(|| obj.get("cursor"))
            .and_then(|v| v.as_u64())
            .map(|i| (i as usize).min(arr.len() - 1))
            .unwrap_or(arr.len() - 1);
        return history_entry_name(&arr[idx]);
    }

    None
}

fn history_entry_name(entry: &Value) -> Option<String> {
    if let Some(s) = entry.as_str() {
        return Some(s.to_string());
    }
    entry
        .get("name")
        .or_else(|| entry.get("label"))
        .or_else(|| entry.get("title"))
        .and_then(|v| v.as_str())
        .map(|s| s.to_string())
}

pub fn parse_document_inspect(val: &Value) -> Option<ParsedDocument> {
    // PhotoCraft returns `{"document": null}` or null when no document is open.
    if val.is_null() {
        return None;
    }
    if val.get("document").map(|v| v.is_null()).unwrap_or(false) && val.get("width").is_none() {
        return None;
    }
    let doc = val.get("document").filter(|v| v.is_object()).unwrap_or(val);
    let width = doc.get("width").and_then(|v| v.as_u64()).unwrap_or(0) as u32;
    let height = doc.get("height").and_then(|v| v.as_u64()).unwrap_or(0) as u32;
    if width == 0 || height == 0 {
        return None;
    }

    let name = doc
        .get("name")
        .and_then(|v| v.as_str())
        .unwrap_or("Untitled")
        .to_string();
    let revision = doc.get("revision").and_then(|v| v.as_u64()).unwrap_or(0);
    let active_layer_id = doc.get("activeLayer").and_then(|v| v.as_u64());
    let has_selection = doc
        .get("hasSelection")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);

    let mut active_layer_name = None;
    let mut active_layer_bounds = None;
    if let (Some(id), Some(layers)) = (
        active_layer_id,
        doc.get("layers").and_then(|v| v.as_array()),
    ) {
        if let Some(layer) = find_layer_in_tree(layers, id) {
            active_layer_name = layer
                .get("name")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string());
            active_layer_bounds = layer.get("bounds").and_then(|b| b.as_array()).and_then(|arr| {
                if arr.len() == 4 {
                    Some([
                        arr[0].as_i64().unwrap_or(0) as i32,
                        arr[1].as_i64().unwrap_or(0) as i32,
                        arr[2].as_i64().unwrap_or(0) as i32,
                        arr[3].as_i64().unwrap_or(0) as i32,
                    ])
                } else {
                    None
                }
            });
        }
    }

    let latest_history_name = extract_latest_history_name(doc);

    Some(ParsedDocument {
        name,
        width,
        height,
        revision,
        active_layer_id,
        active_layer_name,
        active_layer_bounds,
        has_selection,
        latest_history_name,
    })
}

fn connect_best(app: &tauri::AppHandle) -> Result<(PcClient, ControlEndpoint), AppError> {
    let cfg = load_config(app);
    let endpoints = resolve_endpoints(app, &cfg);
    let mut last_err = AppError::Io("PhotoCraft is not running with control enabled.".into());
    for ep in endpoints {
        match PcClient::connect(ep.port, ep.token.as_deref()) {
            Ok(client) => return Ok((client, ep)),
            Err(e) => last_err = e,
        }
    }
    Err(last_err)
}

// ---------- Clipboard Helpers ----------

fn read_clipboard_rgba(max_attempts: usize, delay: Duration) -> Result<RgbaImage, AppError> {
    let mut last_err = String::new();
    for attempt in 0..max_attempts {
        if attempt > 0 {
            std::thread::sleep(delay);
        }
        match arboard::Clipboard::new().and_then(|mut cb| cb.get_image()) {
            Ok(img) => {
                let w = img.width as u32;
                let h = img.height as u32;
                if w > 0 && h > 0 {
                    if let Some(rgba) = RgbaImage::from_raw(w, h, img.bytes.into_owned()) {
                        return Ok(rgba);
                    }
                }
                last_err = "Clipboard image had invalid dimensions.".into();
            }
            Err(e) => {
                last_err = e.to_string();
            }
        }
    }
    Err(AppError::Io(format!(
        "Couldn't read the copied layer from the clipboard: {last_err}"
    )))
}

fn write_clipboard_rgba(img: &RgbaImage, max_attempts: usize, delay: Duration) -> Result<(), AppError> {
    let mut last_err = String::new();
    for attempt in 0..max_attempts {
        if attempt > 0 {
            std::thread::sleep(delay);
        }
        let data = arboard::ImageData {
            width: img.width() as usize,
            height: img.height() as usize,
            bytes: Cow::Borrowed(img.as_raw()),
        };
        match arboard::Clipboard::new().and_then(|mut cb| cb.set_image(data)) {
            Ok(()) => return Ok(()),
            Err(e) => last_err = e.to_string(),
        }
    }
    Err(AppError::Io(format!(
        "Couldn't place the cutout on the clipboard: {last_err}"
    )))
}

// ---------- Status & Menu Trigger Detection ----------

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PluginInstallStatus {
    /// "not_installed", "update_available", or "installed"
    pub state: String,
    /// Number of our 3 bundled `.wasm` plug-ins currently present (0..=3).
    pub installed_count: usize,
    /// Total bundled `.wasm` plug-ins (3).
    pub total_count: usize,
    /// Number of present plug-ins whose bytes or live manifest differ from this build.
    pub outdated_count: usize,
    /// True when all 3 plug-ins are live-registered in the connected PhotoCraft session.
    pub live_registered: bool,
    /// Folder where our `.wasm` plug-ins were found on disk, if any.
    pub installed_folder: Option<String>,
    /// Friendly menu names of any plug-ins missing on disk or missing from the
    /// live connected PhotoCraft session.
    pub missing_plugins: Vec<String>,
}

fn all_bundled_plugin_names() -> Vec<String> {
    BUNDLED_WASMS
        .iter()
        .map(|(_, _, name, _)| (*name).to_string())
        .collect()
}

impl Default for PluginInstallStatus {
    fn default() -> Self {
        Self {
            state: "not_installed".into(),
            installed_count: 0,
            total_count: BUNDLED_WASMS.len(),
            outdated_count: 0,
            live_registered: false,
            installed_folder: None,
            missing_plugins: all_bundled_plugin_names(),
        }
    }
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PhotoCraftStatus {
    /// "connected", "auth_required", or "offline"
    pub state: String,
    pub port: Option<u16>,
    pub source: Option<String>,
    pub document_name: Option<String>,
    pub document_width: Option<u32>,
    pub document_height: Option<u32>,
    pub active_layer_id: Option<u64>,
    pub active_layer_name: Option<String>,
    pub exe_found: bool,
    pub exe_path: Option<String>,
    pub plugins: PluginInstallStatus,
}

fn candidate_plugin_dirs(_app: &tauri::AppHandle, cfg: &PhotoCraftConfig) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    let mut push_unique = |p: PathBuf| {
        if !dirs.iter().any(|existing| existing == &p) {
            dirs.push(p);
        }
    };

    if let Some(custom) = cfg
        .plugins_dir
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        push_unique(PathBuf::from(custom));
    }

    for cfg_dir in candidate_photocraft_config_dirs(cfg) {
        push_unique(cfg_dir.join("Plugins"));
    }

    if let Some(exe) = find_photocraft_exe(cfg.exe_path.as_deref()) {
        if let Some(parent) = exe.parent() {
            push_unique(parent.join("Plugins"));
            push_unique(parent.join("PhotoCraftData").join("Plugins"));
        }
    }

    push_unique(crate::portable::plugins_fallback_dir());

    dirs
}

/// Scans candidate directories on disk for `cutout-mask.wasm`, `cutout-layer.wasm`,
/// and `cutout-editor.wasm`, comparing file bytes against this build's embedded `.wasm`
/// binaries to distinguish up-to-date installations from outdated or partial ones.
fn detect_plugins_in_dirs(dirs: &[PathBuf]) -> PluginInstallStatus {
    let total_count = BUNDLED_WASMS.len();
    let mut best: Option<(usize, usize, PathBuf, Vec<String>)> = None;

    for dir in dirs {
        if !dir.is_dir() {
            continue;
        }
        let mut found = 0usize;
        let mut outdated = 0usize;
        let mut missing = Vec::new();
        for (filename, _, plugin_name, expected_bytes) in BUNDLED_WASMS {
            let path = dir.join(filename);
            if path.is_file() {
                found += 1;
                match std::fs::read(&path) {
                    Ok(disk_bytes) if disk_bytes == expected_bytes => {}
                    _ => outdated += 1,
                }
            } else {
                missing.push((*plugin_name).to_string());
            }
        }
        if found == 0 {
            continue;
        }
        let is_better = match &best {
            None => true,
            Some((best_found, best_outdated, _, _)) => {
                found > *best_found || (found == *best_found && outdated < *best_outdated)
            }
        };
        if is_better {
            best = Some((found, outdated, dir.clone(), missing));
            if found == total_count && outdated == 0 {
                break;
            }
        }
    }

    match best {
        None => PluginInstallStatus::default(),
        Some((installed_count, outdated_count, folder, missing_plugins)) => {
            let state = if outdated_count > 0 || installed_count < total_count {
                "update_available"
            } else {
                "installed"
            };
            PluginInstallStatus {
                state: state.into(),
                installed_count,
                total_count,
                outdated_count,
                live_registered: false,
                installed_folder: Some(folder.display().to_string()),
                missing_plugins,
            }
        }
    }
}

/// Parses PhotoCraft's `plugin.list` response and returns `(matched, outdated, missing_names)`.
pub fn parse_live_plugin_list(val: &Value) -> (usize, usize, Vec<String>) {
    let entries = val
        .as_array()
        .or_else(|| val.get("plugins").and_then(|v| v.as_array()))
        .or_else(|| val.get("items").and_then(|v| v.as_array()))
        .or_else(|| val.get("result").and_then(|v| v.as_array()));

    let Some(list) = entries else {
        return (0, 0, all_bundled_plugin_names());
    };

    let mut matched = 0usize;
    let mut outdated = 0usize;
    let mut missing = Vec::new();
    for (_, plugin_id, plugin_name, _) in BUNDLED_WASMS {
        let found = list.iter().find(|item| {
            let id = item.get("id").and_then(|v| v.as_str()).unwrap_or("");
            let name = item.get("name").and_then(|v| v.as_str()).unwrap_or("");
            id == plugin_id || name.trim() == plugin_name
        });
        if let Some(entry) = found {
            matched += 1;
            let desc = entry
                .get("description")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            if !desc.is_empty() && !desc.contains("Requires PhotoCraft Cutout") {
                outdated += 1;
            }
        } else {
            missing.push((*plugin_name).to_string());
        }
    }
    (matched, outdated, missing)
}

/// Reconciles disk scan status with a live `plugin.list` response from a
/// connected PhotoCraft session. When connected, PhotoCraft's live loaded list
/// is authoritative for missing plug-ins so stale files in another folder never
/// mask plug-ins that PhotoCraft hasn't actually loaded.
fn merge_live_plugin_status(mut status: PluginInstallStatus, val: &Value) -> PluginInstallStatus {
    let (live_matched, live_outdated, live_missing) = parse_live_plugin_list(val);
    status.live_registered = live_matched == status.total_count;
    status.installed_count = live_matched;
    status.outdated_count = status.outdated_count.max(live_outdated);
    status.missing_plugins = live_missing;
    status.state = if live_matched == 0 {
        "not_installed".into()
    } else if live_matched < status.total_count || status.outdated_count > 0 {
        "update_available".into()
    } else {
        "installed".into()
    };
    status
}

fn detect_plugin_status(
    app: &tauri::AppHandle,
    cfg: &PhotoCraftConfig,
    client: Option<&mut PcClient>,
) -> PluginInstallStatus {
    let dirs = candidate_plugin_dirs(app, cfg);
    let mut status = detect_plugins_in_dirs(&dirs);

    if let Some(c) = client {
        if let Ok(val) = c.execute_command("plugin.list", json!({})) {
            status = merge_live_plugin_status(status, &val);
        }
    }

    status
}

fn probe_status(app: &tauri::AppHandle) -> (PhotoCraftStatus, Option<ParsedDocument>) {
    let cfg = load_config(app);
    let exe = find_photocraft_exe(cfg.exe_path.as_deref());
    let exe_found = exe.is_some();
    let exe_path = exe.map(|p| p.display().to_string());

    let endpoints = resolve_endpoints(app, &cfg);
    let mut saw_auth_required = None;

    for ep in endpoints {
        match PcClient::connect(ep.port, ep.token.as_deref()) {
            Ok(mut client) => {
                let doc = client.inspect_document().ok().flatten();
                let plugins = detect_plugin_status(app, &cfg, Some(&mut client));
                let status = PhotoCraftStatus {
                    state: "connected".into(),
                    port: Some(ep.port),
                    source: Some(ep.source.into()),
                    document_name: doc.as_ref().map(|d| d.name.clone()),
                    document_width: doc.as_ref().map(|d| d.width),
                    document_height: doc.as_ref().map(|d| d.height),
                    active_layer_id: doc.as_ref().and_then(|d| d.active_layer_id),
                    active_layer_name: doc.as_ref().and_then(|d| d.active_layer_name.clone()),
                    exe_found,
                    exe_path,
                    plugins,
                };
                return (status, doc);
            }
            Err(e) => {
                // Check if the port is reachable (meaning PhotoCraft is running
                // there, just needing a valid control token).
                let addr: SocketAddr = ([127, 0, 0, 1], ep.port).into();
                if TcpStream::connect_timeout(&addr, Duration::from_millis(250)).is_ok() {
                    let msg = e.to_string();
                    if msg.contains("auth") || msg.contains("token") || msg.contains("closed") {
                        saw_auth_required = Some((ep.port, ep.source));
                    }
                }
            }
        }
    }

    let plugins = detect_plugin_status(app, &cfg, None);

    if let Some((port, source)) = saw_auth_required {
        return (
            PhotoCraftStatus {
                state: "auth_required".into(),
                port: Some(port),
                source: Some(source.into()),
                document_name: None,
                document_width: None,
                document_height: None,
                active_layer_id: None,
                active_layer_name: None,
                exe_found,
                exe_path,
                plugins,
            },
            None,
        );
    }

    (
        PhotoCraftStatus {
            state: "offline".into(),
            port: None,
            source: None,
            document_name: None,
            document_width: None,
            document_height: None,
            active_layer_id: None,
            active_layer_name: None,
            exe_found,
            exe_path,
            plugins,
        },
        None,
    )
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MenuTriggerAction {
    Mask,
    Cutout,
    Editor,
}

impl MenuTriggerAction {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Mask => "mask",
            Self::Cutout => "cutout",
            Self::Editor => "editor",
        }
    }
}

pub fn match_trigger_history(history_name: &str) -> Option<MenuTriggerAction> {
    let trimmed = history_name.trim();
    if trimmed == TRIGGER_MASK_NAME {
        Some(MenuTriggerAction::Mask)
    } else if trimmed == TRIGGER_LAYER_NAME {
        Some(MenuTriggerAction::Cutout)
    } else if trimmed == TRIGGER_EDITOR_NAME {
        Some(MenuTriggerAction::Editor)
    } else {
        None
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct MenuTriggerEvent {
    action: &'static str,
}

/// Live-installs all 3 `.wasm` trigger plug-ins into the currently connected
/// PhotoCraft process via `plugin.install {data: "<base64>", replace: true}`.
fn live_install_plugins(client: &mut PcClient) -> Result<usize, AppError> {
    let mut installed = 0usize;
    for (_, _, _, bytes) in BUNDLED_WASMS {
        let encoded = base64::engine::general_purpose::STANDARD.encode(bytes);
        client.execute_command(
            "plugin.install",
            json!({
                "data": encoded,
                "replace": true,
            }),
        )?;
        installed += 1;
    }
    Ok(installed)
}

fn live_remove_plugins(client: &mut PcClient) -> usize {
    let mut removed = 0usize;
    for (_, plugin_id, _, _) in BUNDLED_WASMS {
        if client
            .execute_command("plugin.remove", json!({ "id": plugin_id }))
            .is_ok()
        {
            removed += 1;
        }
    }
    removed
}

/// Starts the lightweight background watcher that keeps connection status in
/// sync, auto-installs the `.wasm` menu triggers once per PhotoCraft session,
/// and reacts when the user clicks `Filter › Plug-ins › Cutout: …`.
pub fn start_watcher(app: tauri::AppHandle) {
    if WATCHER_STARTED.swap(true, Ordering::SeqCst) {
        return;
    }

    std::thread::spawn(move || {
        let mut last_status: Option<PhotoCraftStatus> = None;
        let mut live_installed_port: Option<u16> = None;
        let mut last_seen_revision: Option<u64> = None;

        loop {
            let (status, doc) = probe_status(&app);
            let is_connected = status.state == "connected";

            if last_status.as_ref() != Some(&status) {
                let _ = app.emit("photocraft-status", &status);
                last_status = Some(status.clone());
            }

            if !is_connected {
                live_installed_port = None;
                last_seen_revision = None;
                std::thread::sleep(Duration::from_millis(1400));
                continue;
            }

            // Auto-register the 3 `.wasm` menu items once when a PhotoCraft
            // session comes online.
            if let Some(port) = status.port {
                if live_installed_port != Some(port) && load_config(&app).auto_install_menu_plugins
                {
                    if let Ok((mut client, _)) = connect_best(&app) {
                        let _ = live_install_plugins(&mut client);
                    }
                    live_installed_port = Some(port);
                }
            }

            // Watch for a new history entry matching one of our 3 `.wasm` triggers.
            if !BUSY_ROUNDTRIP.load(Ordering::SeqCst) {
                if let Some(ref d) = doc {
                    let is_new_rev = last_seen_revision != Some(d.revision);
                    if is_new_rev {
                        last_seen_revision = Some(d.revision);
                        if let Some(action) = d
                            .latest_history_name
                            .as_deref()
                            .and_then(match_trigger_history)
                        {
                            // Undo the no-op trigger step immediately so
                            // PhotoCraft's history stays clean.
                            if let Ok((mut client, _)) = connect_best(&app) {
                                let _ = client.execute_command("edit.undo", json!({}));
                                if let Ok(Some(after_undo)) = client.inspect_document() {
                                    last_seen_revision = Some(after_undo.revision);
                                }
                            }

                            if action == MenuTriggerAction::Editor {
                                show_and_focus_main_window(&app);
                            }

                            let _ = app.emit(
                                "photocraft-menu-trigger",
                                MenuTriggerEvent {
                                    action: action.as_str(),
                                },
                            );
                        }
                    }
                }
            }

            std::thread::sleep(Duration::from_millis(450));
        }
    });
}

pub fn show_and_focus_main_window(app: &tauri::AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
    }
}

// ---------- Round-Trip Operations ----------

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PulledLayer {
    pub path: String,
    pub width: u32,
    pub height: u32,
    pub document_name: String,
    pub layer_id: u64,
    pub layer_name: String,
}

fn pull_active_layer_blocking(app: &tauri::AppHandle) -> Result<PulledLayer, AppError> {
    let (mut client, _) = connect_best(app)?;
    let doc = client.inspect_document()?.ok_or_else(|| {
        AppError::Io("Open an image in PhotoCraft before pulling a layer.".into())
    })?;
    let layer_id = doc.active_layer_id.ok_or_else(|| {
        AppError::Io("Select a raster layer in PhotoCraft first.".into())
    })?;
    let layer_name = doc
        .active_layer_name
        .unwrap_or_else(|| format!("Layer {layer_id}"));

    // Select the whole layer canvas so a stray marquee selection does not crop
    // the pulled pixels, copy to clipboard, then restore clean selection state.
    let _ = client.execute_command("select.all", json!({}));
    client.execute_command("edit.copy", json!({}))?;
    std::thread::sleep(Duration::from_millis(50));
    let rgba = read_clipboard_rgba(10, Duration::from_millis(45))?;
    let _ = client.execute_command("select.deselect", json!({}));

    let dir = crate::results_dir(app)?.join("photocraft");
    std::fs::create_dir_all(&dir).map_err(|e| AppError::Io(e.to_string()))?;
    let n = crate::next_result_id();
    let path = dir.join(format!("pc-pull-{}-{n}.png", std::process::id()));
    let (width, height) = (rgba.width(), rgba.height());
    image::DynamicImage::ImageRgba8(rgba)
        .save_with_format(&path, image::ImageFormat::Png)
        .map_err(|e| AppError::EncodeFailed(e.to_string()))?;

    Ok(PulledLayer {
        path: path.display().to_string(),
        width,
        height,
        document_name: doc.name,
        layer_id,
        layer_name,
    })
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApplyResult {
    pub mode: String,
    pub document_name: String,
    pub layer_name: String,
}

fn apply_rgba_to_photocraft(
    app: &tauri::AppHandle,
    rgba: &RgbaImage,
    mode: &str,
    source_layer_id: Option<u64>,
    source_layer_name: Option<&str>,
) -> Result<ApplyResult, AppError> {
    if !matches!(mode, "mask" | "cutout") {
        return Err(AppError::Io(format!(
            "Unknown PhotoCraft output mode: {mode} (expected 'mask' or 'cutout')."
        )));
    }

    let cfg = load_config(app);
    let (mut client, _) = connect_best(app)?;
    let doc = client.inspect_document()?.ok_or_else(|| {
        AppError::Io("No document is open in PhotoCraft.".into())
    })?;

    let target_source_id = source_layer_id
        .or(doc.active_layer_id)
        .ok_or_else(|| AppError::Io("No active layer found in PhotoCraft.".into()))?;
    let layer_name = source_layer_name
        .map(str::to_string)
        .or(doc.active_layer_name)
        .unwrap_or_else(|| format!("Layer {target_source_id}"));

    // Clear selection and ensure the source layer is targeted so paste lands
    // directly above it with exact alignment.
    let _ = client.execute_command("select.deselect", json!({}));
    let _ = client.execute_command("layer.select", json!({ "layer": target_source_id }));

    write_clipboard_rgba(rgba, 6, Duration::from_millis(35))?;
    std::thread::sleep(Duration::from_millis(40));

    if client
        .execute_command("edit.pasteSpecial.pasteInPlace", json!({}))
        .is_err()
    {
        client.execute_command("edit.paste", json!({}))?;
    }

    let after_paste = client.inspect_document()?.ok_or_else(|| {
        AppError::Io("PhotoCraft document closed during paste.".into())
    })?;
    let pasted_layer_id = after_paste.active_layer_id.ok_or_else(|| {
        AppError::Io("Couldn't identify the pasted cutout layer in PhotoCraft.".into())
    })?;

    if mode == "mask" {
        // Non-destructive mask workflow: load alpha of pasted cutout as a
        // selection, delete the temporary layer, and turn the selection into a
        // layer mask on the original source layer.
        client.execute_command(
            "select.loadSelection",
            json!({
                "channel": "transparency",
                "layer": pasted_layer_id,
            }),
        )?;
        let _ = client.execute_command("layer.delete", json!({ "layer": pasted_layer_id }));
        client.execute_command("layer.select", json!({ "layer": target_source_id }))?;
        client.execute_command(
            "layer.layerMask.revealSelection",
            json!({ "layer": target_source_id }),
        )?;
        let _ = client.execute_command("select.deselect", json!({}));
    } else {
        // Transparent cutout layer mode: rename cleanly and optionally hide the
        // original layer so the cutout is immediately visible.
        let _ = client.execute_command(
            "layer.renameLayer",
            json!({
                "layer": pasted_layer_id,
                "name": format!("{layer_name} (Cutout)"),
            }),
        );
        if cfg.hide_source_on_cutout && pasted_layer_id != target_source_id {
            let _ = client.execute_command(
                "layer.setProps",
                json!({
                    "layer": target_source_id,
                    "layerId": target_source_id,
                    "visible": false,
                }),
            );
        }
    }

    Ok(ApplyResult {
        mode: mode.to_string(),
        document_name: doc.name,
        layer_name,
    })
}

// ---------- Tauri Commands ----------

#[tauri::command]
pub async fn photocraft_status(app: tauri::AppHandle) -> PhotoCraftStatus {
    tauri::async_runtime::spawn_blocking(move || probe_status(&app).0)
        .await
        .unwrap_or(PhotoCraftStatus {
            state: "offline".into(),
            port: None,
            source: None,
            document_name: None,
            document_width: None,
            document_height: None,
            active_layer_id: None,
            active_layer_name: None,
            exe_found: false,
            exe_path: None,
            plugins: PluginInstallStatus::default(),
        })
}

#[tauri::command]
pub fn photocraft_get_config(app: tauri::AppHandle) -> PhotoCraftConfig {
    load_config(&app)
}

#[tauri::command]
pub fn photocraft_set_config(
    app: tauri::AppHandle,
    config: PhotoCraftConfig,
) -> Result<PhotoCraftConfig, AppError> {
    save_config(&app, &config)?;
    Ok(config)
}

#[tauri::command]
pub async fn photocraft_launch(
    app: tauri::AppHandle,
    exe_override: Option<String>,
) -> Result<String, AppError> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut cfg = load_config(&app);
        if let Some(path) = exe_override.filter(|s| !s.trim().is_empty()) {
            cfg.exe_path = Some(path);
            save_config(&app, &cfg)?;
        }

        let exe = find_photocraft_exe(cfg.exe_path.as_deref()).ok_or_else(|| {
            AppError::FileNotFound(
                "Couldn't find PhotoCraft automatically. Choose photocraft.exe in Settings > PhotoCraft."
                    .into(),
            )
        })?;

        let port = if cfg.port > 0 { cfg.port } else { DEFAULT_PORT };
        let (token_path, _) = if let Some(ref custom) = cfg.token_file {
            if !custom.trim().is_empty() {
                let p = PathBuf::from(custom);
                let tok = read_token_file(&p).unwrap_or_default();
                (p, tok)
            } else {
                ensure_managed_token(&app)?
            }
        } else {
            ensure_managed_token(&app)?
        };

        let mut cmd = std::process::Command::new(&exe);
        cmd.arg("--control")
            .arg(port.to_string())
            .arg("--control-token-file")
            .arg(&token_path);

        cmd.spawn().map_err(|e| {
            AppError::Io(format!(
                "Couldn't launch PhotoCraft ({}): {e}",
                exe.display()
            ))
        })?;

        Ok(exe.display().to_string())
    })
    .await
    .map_err(|e| AppError::Io(format!("launch task panicked: {e}")))?
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginInstallReport {
    pub folder: String,
    pub files: Vec<String>,
    pub live_installed: bool,
    /// "installed", "updated", or "reinstalled"
    pub action: String,
    pub plugins: PluginInstallStatus,
}

/// Writes `cutout-mask.wasm`, `cutout-layer.wasm`, and `cutout-editor.wasm` to
/// disk (reusing an existing detected/saved Plug-ins folder when updating or
/// reinstalling, or defaulting to PhotoCraft's standard Plug-ins folder) and
/// live-installs/replaces them in a connected PhotoCraft session.
#[tauri::command]
pub async fn photocraft_install_plugins(
    app: tauri::AppHandle,
    target_dir: Option<String>,
) -> Result<PluginInstallReport, AppError> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut cfg = load_config(&app);
        let prev = detect_plugin_status(&app, &cfg, None);
        let action = match prev.state.as_str() {
            "update_available" => "updated",
            "installed" => "reinstalled",
            _ => "installed",
        };

        let custom_dir = target_dir
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(PathBuf::from);

        let dir = if let Some(ref custom) = custom_dir {
            custom.clone()
        } else if let Some(ref saved) = cfg
            .plugins_dir
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            PathBuf::from(saved)
        } else if let Some(ref existing) = prev.installed_folder {
            PathBuf::from(existing)
        } else {
            candidate_photocraft_config_dirs(&cfg)
                .into_iter()
                .next()
                .map(|d| d.join("Plugins"))
                .unwrap_or_else(crate::portable::plugins_fallback_dir)
        };

        std::fs::create_dir_all(&dir).map_err(|e| {
            AppError::Io(format!(
                "Couldn't create Plug-ins folder ({}): {e}",
                dir.display()
            ))
        })?;

        let mut files = Vec::new();
        for (filename, _, _, bytes) in BUNDLED_WASMS {
            let dest = dir.join(filename);
            std::fs::write(&dest, bytes).map_err(|e| {
                AppError::Io(format!("Couldn't write {}: {e}", dest.display()))
            })?;
            files.push(filename.to_string());
        }

        if custom_dir.is_some() {
            cfg.plugins_dir = Some(dir.display().to_string());
            let _ = save_config(&app, &cfg);
        }

        let live_installed = connect_best(&app)
            .and_then(|(mut client, _)| live_install_plugins(&mut client))
            .is_ok();

        let (status, _) = probe_status(&app);
        let plugins = status.plugins.clone();
        let _ = app.emit("photocraft-status", &status);

        Ok(PluginInstallReport {
            folder: dir.display().to_string(),
            files,
            live_installed,
            action: action.into(),
            plugins,
        })
    })
    .await
    .map_err(|e| AppError::Io(format!("plugin install task panicked: {e}")))?
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginUninstallReport {
    pub removed_files: Vec<String>,
    pub folders: Vec<String>,
    pub live_unregistered: usize,
    pub plugins: PluginInstallStatus,
}

/// Deletes ONLY our three bundled `.wasm` menu trigger files from the given
/// candidate directories, leaving every other file in those folders untouched.
fn uninstall_plugins_in_dirs(dirs: &[PathBuf]) -> (Vec<String>, Vec<String>) {
    let mut removed_files = Vec::new();
    let mut folders = Vec::new();
    for dir in dirs {
        if !dir.is_dir() {
            continue;
        }
        let mut removed_here = false;
        for (filename, _, _, _) in BUNDLED_WASMS {
            let candidate = dir.join(filename);
            if candidate.is_file() && std::fs::remove_file(&candidate).is_ok() {
                removed_files.push(filename.to_string());
                removed_here = true;
            }
        }
        if removed_here {
            folders.push(dir.display().to_string());
        }
    }
    (removed_files, folders)
}

/// Uninstalls our three `.wasm` plug-ins from disk across all known PhotoCraft
/// plug-in folders, unregisters them live if PhotoCraft is connected, and turns
/// off auto-registration so the background watcher does not re-add them.
#[tauri::command]
pub async fn photocraft_uninstall_plugins(
    app: tauri::AppHandle,
) -> Result<PluginUninstallReport, AppError> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut cfg = load_config(&app);
        let dirs = candidate_plugin_dirs(&app, &cfg);
        let (removed_files, folders) = uninstall_plugins_in_dirs(&dirs);

        // Clean up our fallback directory inside `data/` if it is now empty.
        let fallback = crate::portable::plugins_fallback_dir();
        if fallback.is_dir() {
            let is_empty = std::fs::read_dir(&fallback)
                .map(|mut rd| rd.next().is_none())
                .unwrap_or(false);
            if is_empty {
                let _ = std::fs::remove_dir(&fallback);
            }
        }

        // Disable auto-registration and forget any custom saved plug-ins folder
        // so the watcher never re-registers them automatically after uninstall.
        cfg.auto_install_menu_plugins = false;
        cfg.plugins_dir = None;
        let _ = save_config(&app, &cfg);

        let live_unregistered = connect_best(&app)
            .map(|(mut client, _)| live_remove_plugins(&mut client))
            .unwrap_or(0);

        let (status, _) = probe_status(&app);
        let plugins = status.plugins.clone();
        let _ = app.emit("photocraft-status", &status);

        Ok(PluginUninstallReport {
            removed_files,
            folders,
            live_unregistered,
            plugins,
        })
    })
    .await
    .map_err(|e| AppError::Io(format!("plugin uninstall task panicked: {e}")))?
}

/// Pulls the active layer from PhotoCraft into a temporary PNG file so Cutout
/// can open it directly in its workspace.
#[tauri::command]
pub async fn photocraft_pull_layer(app: tauri::AppHandle) -> Result<PulledLayer, AppError> {
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = BusyGuard::acquire().ok_or_else(|| {
            AppError::Io("Another PhotoCraft operation is already running.".into())
        })?;
        pull_active_layer_blocking(&app)
    })
    .await
    .map_err(|e| AppError::Io(format!("pull task panicked: {e}")))?
}

/// Sends a Cutout result back to PhotoCraft as either a non-destructive Layer
/// Mask (`mode = "mask"`) or a transparent Cutout Layer (`mode = "cutout"`).
/// Renders any active edge/defringe/color effects first so what you see in
/// Cutout is exactly what lands in PhotoCraft.
#[tauri::command]
pub async fn photocraft_apply_result(
    app: tauri::AppHandle,
    result_path: String,
    mode: String,
    source_layer_id: Option<u64>,
    source_layer_name: Option<String>,
    effects: Option<image_ops::Effects>,
) -> Result<ApplyResult, AppError> {
    if !Path::new(&result_path).exists() {
        return Err(AppError::Io(
            "The processed cutout is no longer available. Run Remove Background first.".into(),
        ));
    }

    tauri::async_runtime::spawn_blocking(move || {
        let _guard = BusyGuard::acquire().ok_or_else(|| {
            AppError::Io("Another PhotoCraft operation is already running.".into())
        })?;

        // Apply edge/defringe/color adjustments onto a transparent PNG, keeping
        // the exact original canvas dimensions so in-place pasting aligns 1:1.
        let mut fx = effects.unwrap_or_default();
        fx.auto_crop = false;
        fx.canvas_width = None;
        fx.canvas_height = None;
        fx.scale_percent = None;
        fx.target_width = None;
        fx.target_height = None;
        fx.blur_bg = 0;
        fx.gradient = None;

        let render = image_ops::ExportRender {
            format: image_ops::ExportFormat::Png,
            color: None,
            image: None,
            fx,
            blur_source: None,
        };
        let bytes = image_ops::encode_cutout(&result_path, &render)?;
        let rgba = image::load_from_memory(&bytes)
            .map_err(|e| AppError::DecodeFailed(format!("cutout PNG: {e}")))?
            .to_rgba8();

        apply_rgba_to_photocraft(
            &app,
            &rgba,
            &mode,
            source_layer_id,
            source_layer_name.as_deref(),
        )
    })
    .await
    .map_err(|e| AppError::Io(format!("apply task panicked: {e}")))?
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QuickRemoveResult {
    pub mode: String,
    pub document_name: String,
    pub layer_name: String,
    pub model_label: String,
    pub elapsed_ms: u64,
    pub backend: Option<String>,
}

/// 1-click headless PhotoCraft workflow: pulls active layer → runs whichever
/// Cutout model is currently selected (built-in or custom `.onnx`) → applies
/// back to PhotoCraft as a Layer Mask or Cutout Layer.
#[tauri::command]
pub async fn photocraft_quick_remove(
    app: tauri::AppHandle,
    mode: String,
    model: Option<String>,
) -> Result<QuickRemoveResult, AppError> {
    let spec = crate::resolve_model_spec_pub(&app, model.as_deref())?;
    let model_label = spec.label.clone();

    tauri::async_runtime::spawn_blocking(move || {
        let _guard = BusyGuard::acquire().ok_or_else(|| {
            AppError::Io("Another PhotoCraft operation is already running.".into())
        })?;

        let pulled = pull_active_layer_blocking(&app)?;
        let (result_path, _w, _h, elapsed_ms) =
            crate::run_removal_pipeline_pub(&app, &pulled.path, &spec, None)?;

        let rgba = image::open(&result_path)
            .map_err(|e| AppError::DecodeFailed(format!("cutout result: {e}")))?
            .to_rgba8();
        let applied = apply_rgba_to_photocraft(
            &app,
            &rgba,
            &mode,
            Some(pulled.layer_id),
            Some(&pulled.layer_name),
        )?;

        let _ = std::fs::remove_file(&pulled.path);
        let _ = std::fs::remove_file(&result_path);

        Ok(QuickRemoveResult {
            mode: applied.mode,
            document_name: applied.document_name,
            layer_name: applied.layer_name,
            model_label,
            elapsed_ms,
            backend: crate::inference::last_backend().map(|b| b.to_string()),
        })
    })
    .await
    .map_err(|e| AppError::Io(format!("quick remove task panicked: {e}")))?
}

// ---------- System Tray ----------

pub fn setup_tray(app: &tauri::AppHandle) -> tauri::Result<()> {
    use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
    use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};

    let show = MenuItem::with_id(app, "tray_show", "Show PhotoCraft Cutout", true, None::<&str>)?;
    let sep1 = PredefinedMenuItem::separator(app)?;
    let quick_mask = MenuItem::with_id(
        app,
        "tray_pc_mask",
        "PhotoCraft: Remove Background (Mask)",
        true,
        None::<&str>,
    )?;
    let quick_cutout = MenuItem::with_id(
        app,
        "tray_pc_cutout",
        "PhotoCraft: Remove Background (Cutout Layer)",
        true,
        None::<&str>,
    )?;
    let sep2 = PredefinedMenuItem::separator(app)?;
    let quit = MenuItem::with_id(app, "tray_quit", "Quit PhotoCraft Cutout", true, None::<&str>)?;

    let menu = Menu::with_items(app, &[&show, &sep1, &quick_mask, &quick_cutout, &sep2, &quit])?;

    let mut builder = TrayIconBuilder::with_id("photocraft-cutout-tray")
        .menu(&menu)
        .tooltip("PhotoCraft Cutout")
        .on_menu_event(|app, event| match event.id.as_ref() {
            "tray_show" => show_and_focus_main_window(app),
            "tray_pc_mask" => {
                let _ = app.emit("photocraft-menu-trigger", MenuTriggerEvent { action: "mask" });
            }
            "tray_pc_cutout" => {
                let _ = app.emit(
                    "photocraft-menu-trigger",
                    MenuTriggerEvent { action: "cutout" },
                );
            }
            "tray_quit" => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_and_focus_main_window(tray.app_handle());
            }
        });

    if let Some(icon) = app.default_window_icon().cloned() {
        builder = builder.icon(icon);
    }

    let _ = builder.build(app)?;
    Ok(())
}

// ---------- Unit Tests ----------

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;

    #[test]
    fn embedded_wasm_plugins_have_valid_headers_and_manifests() {
        for (filename, expected_id, expected_name, bytes) in BUNDLED_WASMS {
            assert!(
                bytes.len() > 8 && &bytes[0..4] == b"\0asm",
                "{filename} is not a valid WebAssembly module"
            );
            let as_str = String::from_utf8_lossy(bytes);
            assert!(
                as_str.contains(expected_id),
                "{filename} manifest missing expected plugin id {expected_id}"
            );
            assert!(
                as_str.contains(expected_name),
                "{filename} manifest missing expected menu name {expected_name}"
            );
        }
    }

    #[test]
    fn detects_not_installed_installed_and_outdated_plugins_on_disk() {
        let base = std::env::temp_dir().join(format!(
            "pc-cutout-plugin-test-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&base).unwrap();

        // 1. Empty directory => not_installed
        let empty = detect_plugins_in_dirs(&[base.clone()]);
        assert_eq!(empty.state, "not_installed");
        assert_eq!(empty.installed_count, 0);
        assert_eq!(empty.outdated_count, 0);
        assert!(empty.installed_folder.is_none());

        // 2. Partial install (only 1 of 3) => update_available
        std::fs::write(base.join("cutout-mask.wasm"), WASM_MASK).unwrap();
        let partial = detect_plugins_in_dirs(&[base.clone()]);
        assert_eq!(partial.state, "update_available");
        assert_eq!(partial.installed_count, 1);
        assert_eq!(partial.outdated_count, 0);
        assert_eq!(partial.installed_folder.as_deref(), Some(base.to_string_lossy().as_ref()));

        // 3. All 3 present, 1 outdated byte payload => update_available
        std::fs::write(base.join("cutout-layer.wasm"), b"\0asm-older-build").unwrap();
        std::fs::write(base.join("cutout-editor.wasm"), WASM_EDITOR).unwrap();
        let outdated = detect_plugins_in_dirs(&[base.clone()]);
        assert_eq!(outdated.state, "update_available");
        assert_eq!(outdated.installed_count, 3);
        assert_eq!(outdated.outdated_count, 1);

        // 4. All 3 match current bundled bytes => installed
        std::fs::write(base.join("cutout-layer.wasm"), WASM_LAYER).unwrap();
        let installed = detect_plugins_in_dirs(&[base.clone()]);
        assert_eq!(installed.state, "installed");
        assert_eq!(installed.installed_count, 3);
        assert_eq!(installed.outdated_count, 0);

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn parses_live_plugin_list_and_flags_older_descriptions() {
        let up_to_date = json!({
            "plugins": [
                { "id": "com.photocraftcutout.mask", "name": "Cutout: Mask", "description": "Requires PhotoCraft Cutout (Avelgene/photocraft-cutout) running." },
                { "id": "com.photocraftcutout.layer", "name": "Cutout: Cutout Layer", "description": "Requires PhotoCraft Cutout (Avelgene/photocraft-cutout) running." },
                { "id": "com.photocraftcutout.editor", "name": "Cutout: Open in Editor", "description": "Requires PhotoCraft Cutout (Avelgene/photocraft-cutout) running." }
            ]
        });
        assert_eq!(parse_live_plugin_list(&up_to_date), (3, 0, vec![]));

        let older = json!([
            { "id": "com.photocraftcutout.mask", "name": "Cutout: Mask", "description": "Old description without build requirement" },
            { "id": "com.photocraftcutout.layer", "name": "Cutout: Cutout Layer", "description": "Requires PhotoCraft Cutout" }
        ]);
        assert_eq!(
            parse_live_plugin_list(&older),
            (2, 1, vec!["Cutout: Open in Editor".to_string()])
        );
    }

    #[test]
    fn flags_missing_plugins_when_live_session_has_none_loaded() {
        let disk_installed = PluginInstallStatus {
            state: "installed".into(),
            installed_count: 3,
            total_count: 3,
            outdated_count: 0,
            live_registered: false,
            installed_folder: Some("/tmp/Plugins".into()),
            missing_plugins: vec![],
        };
        let merged = merge_live_plugin_status(disk_installed, &json!({ "plugins": [] }));
        assert_eq!(merged.state, "not_installed");
        assert_eq!(merged.installed_count, 0);
        assert!(!merged.live_registered);
        assert_eq!(merged.missing_plugins.len(), 3);
    }

    #[test]
    fn matches_all_three_menu_triggers() {
        assert_eq!(
            match_trigger_history("Cutout: Mask"),
            Some(MenuTriggerAction::Mask)
        );
        assert_eq!(
            match_trigger_history("Cutout: Cutout Layer"),
            Some(MenuTriggerAction::Cutout)
        );
        assert_eq!(
            match_trigger_history("Cutout: Open in Editor"),
            Some(MenuTriggerAction::Editor)
        );
        assert_eq!(match_trigger_history("Gaussian Blur"), None);
    }

    #[test]
    fn parses_document_inspect_with_nested_layers_and_history_formats() {
        let payload = json!({
            "name": "portrait.psd",
            "width": 1920,
            "height": 1080,
            "revision": 42,
            "activeLayer": 7,
            "hasSelection": false,
            "layers": [
                {
                    "id": 1,
                    "name": "Group",
                    "children": [
                        { "id": 7, "name": "Subject", "bounds": [10, 20, 500, 800] }
                    ]
                }
            ],
            "history": [
                { "name": "Open" },
                { "name": "Cutout: Mask" }
            ]
        });

        let parsed = parse_document_inspect(&payload).expect("should parse");
        assert_eq!(parsed.name, "portrait.psd");
        assert_eq!(parsed.width, 1920);
        assert_eq!(parsed.height, 1080);
        assert_eq!(parsed.revision, 42);
        assert_eq!(parsed.active_layer_id, Some(7));
        assert_eq!(parsed.active_layer_name.as_deref(), Some("Subject"));
        assert_eq!(parsed.active_layer_bounds, Some([10, 20, 500, 800]));
        assert_eq!(parsed.latest_history_name.as_deref(), Some("Cutout: Mask"));
    }

    #[test]
    fn challenge_response_auth_roundtrip_over_loopback() {
        let token = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
        let listener = TcpListener::bind(("127.0.0.1", 0)).expect("bind mock server");
        let port = listener.local_addr().unwrap().port();

        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            let mut line = String::new();

            // 1. Challenge request
            reader.read_line(&mut line).unwrap();
            let req1: Value = serde_json::from_str(&line).unwrap();
            assert_eq!(req1["method"], "auth.challenge");
            let id1 = req1["id"].as_u64().unwrap();
            let client_nonce = req1["params"]["clientNonce"].as_str().unwrap();
            let server_nonce = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
            let server_proof = compute_challenge_proof(
                token,
                "photocraft-control-v1 server",
                client_nonce,
                server_nonce,
            )
            .unwrap();
            let resp1 = json!({
                "id": id1,
                "ok": true,
                "result": { "serverNonce": server_nonce, "serverProof": server_proof }
            });
            writeln!(stream, "{resp1}").unwrap();

            // 2. Client proof
            line.clear();
            reader.read_line(&mut line).unwrap();
            let req2: Value = serde_json::from_str(&line).unwrap();
            assert_eq!(req2["method"], "auth");
            let id2 = req2["id"].as_u64().unwrap();
            let expected_client = compute_challenge_proof(
                token,
                "photocraft-control-v1 client",
                client_nonce,
                server_nonce,
            )
            .unwrap();
            assert_eq!(req2["params"]["proof"].as_str().unwrap(), expected_client);
            let resp2 = json!({ "id": id2, "ok": true, "result": { "authenticated": true } });
            writeln!(stream, "{resp2}").unwrap();

            // 3. Engine execute
            line.clear();
            reader.read_line(&mut line).unwrap();
            let req3: Value = serde_json::from_str(&line).unwrap();
            assert_eq!(req3["method"], "engine.execute");
            assert_eq!(req3["params"]["command"], "document.inspect");
            let id3 = req3["id"].as_u64().unwrap();
            let resp3 = json!({
                "id": id3,
                "ok": true,
                "result": { "name": "test.psd", "width": 800, "height": 600, "revision": 3, "activeLayer": 1, "layers": [{ "id": 1, "name": "BG" }] }
            });
            writeln!(stream, "{resp3}").unwrap();
        });

        let mut client = PcClient::connect(port, Some(token)).expect("connect + auth");
        let doc = client.inspect_document().expect("inspect").expect("doc");
        assert_eq!(doc.name, "test.psd");
        assert_eq!(doc.active_layer_id, Some(1));
        server.join().unwrap();
    }

    #[test]
    fn uninstall_plugins_in_dirs_removes_only_bundled_wasms() {
        let base = std::env::temp_dir().join(format!(
            "pc-uninstall-test-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&base).unwrap();
        std::fs::write(base.join("cutout-mask.wasm"), WASM_MASK).unwrap();
        std::fs::write(base.join("cutout-layer.wasm"), WASM_LAYER).unwrap();
        std::fs::write(base.join("cutout-editor.wasm"), WASM_EDITOR).unwrap();
        std::fs::write(base.join("third-party-filter.wasm"), b"\0asm-other").unwrap();

        let (removed, folders) = uninstall_plugins_in_dirs(&[base.clone()]);
        assert_eq!(removed.len(), 3);
        assert_eq!(folders.len(), 1);
        assert!(!base.join("cutout-mask.wasm").exists());
        assert!(!base.join("cutout-layer.wasm").exists());
        assert!(!base.join("cutout-editor.wasm").exists());
        assert!(base.join("third-party-filter.wasm").exists());

        let _ = std::fs::remove_dir_all(&base);
    }
}
