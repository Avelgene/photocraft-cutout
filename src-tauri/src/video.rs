//! Single-subject video background removal and animated transparent WebP export.
//!
//! Decoded frames arrive from the WebView (`WebCodecs` / `<video>`) so no FFmpeg
//! binary is required. Tracking uses Meta's SAM 2.1 Hiera-Tiny full video
//! pipeline (Apache-2.0, downloaded on demand into `data/models/sam2.1-tiny/`)
//! with per-graph GPU -> CPU fallback, fast edge-guided mask refinement, union
//! auto-crop across all frames, and native `libwebp` animated RGBA WebP output.

use std::collections::{HashMap, VecDeque};
use std::io::Cursor;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::Instant;

use image::codecs::gif::GifDecoder;
use image::{
    imageops::FilterType, AnimationDecoder, DynamicImage, GenericImageView, ImageBuffer, RgbImage,
    Rgba, RgbaImage,
};
use ort::session::Session;
use ort::value::Tensor;
use serde::{Deserialize, Serialize};
use tauri::{Emitter, Manager};
use webp_animation::{
    AnimParams, Decoder as WebpAnimDecoder, Encoder, EncoderOptions, EncodingConfig, EncodingType,
    LossyEncodingConfig,
};

use crate::AppError;

const IMAGE_SIZE: usize = 1024;
const FEAT_SIZE: usize = 64;
const FEAT_TOKENS: usize = FEAT_SIZE * FEAT_SIZE; // 4096
const HIDDEN_DIM: usize = 256;
const MEM_DIM: usize = 64;
const NUM_MASKMEM: usize = 7;
const MAX_OBJ_PTRS: usize = 16;
const TOTAL_MEM_TOKENS: usize = NUM_MASKMEM * FEAT_TOKENS + MAX_OBJ_PTRS * 4; // 28736

static VIDEO_CANCEL: AtomicBool = AtomicBool::new(false);
static NEXT_VIDEO_ID: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VideoPromptPoint {
    /// Normalized coordinates in 0.0..=1.0 relative to frame width/height.
    pub x: f32,
    pub y: f32,
    /// `1` = keep (foreground), `0` = exclude (background).
    pub label: i32,
}

#[derive(Debug, Deserialize)]
struct Sam2Constants {
    memory_temporal_positional_encoding: Vec<Vec<f32>>,
    image_mean: [f32; 3],
    image_std: [f32; 3],
}

struct GraphSession {
    path: PathBuf,
    session: Session,
    backend: &'static str,
}

impl GraphSession {
    fn open(path: PathBuf) -> Result<Self, AppError> {
        let (session, backend) = crate::inference::create_session_for(&path, true)?;
        Ok(Self {
            path,
            session,
            backend,
        })
    }

    fn run_with_fallback<T>(
        &mut self,
        mut f: impl FnMut(&mut Session) -> Result<T, AppError>,
    ) -> Result<T, AppError> {
        match f(&mut self.session) {
            Ok(val) => Ok(val),
            Err(err) => {
                if self.backend == "CPU" {
                    return Err(err);
                }
                let reason = format!(
                    "{} run failed for {}: {err}",
                    self.backend,
                    self.path.file_name().and_then(|n| n.to_str()).unwrap_or("graph")
                );
                crate::memstat::log_line(&format!("[video] {reason}; retrying on CPU"));
                crate::inference::mark_gpu_failed_for(&self.path, &reason);
                let (cpu_session, backend) = crate::inference::create_session_for(&self.path, false)?;
                self.session = cpu_session;
                self.backend = backend;
                f(&mut self.session)
            }
        }
    }
}

struct Sam2Bundle {
    dir: PathBuf,
    constants: Sam2Constants,
    vision_encoder: GraphSession,
    mask_decoder: GraphSession,
    memory_encoder: GraphSession,
    memory_attention: GraphSession,
    pointer_tpos: GraphSession,
}

#[derive(Clone)]
struct VisionFeatures {
    feats0: Vec<f32>,          // [1, 32, 256, 256]
    feats1: Vec<f32>,          // [1, 64, 128, 128]
    feats2: Vec<f32>,          // [1, 256, 64, 64]
    feats2_no_mem: Vec<f32>,   // [1, 256, 64, 64]
    vision_pos_embed: Vec<f32>,// [1, 256, 64, 64]
}

struct CachedPreviewFrame {
    frame_key: String,
    width: u32,
    height: u32,
    rgb: RgbImage,
    features: VisionFeatures,
}

struct FrameMemory {
    frame_offset: usize,
    tokens: Vec<f32>, // [4096, 1, 64]
    pos: Vec<f32>,    // [4096, 1, 64]
}

struct PointerMemory {
    frame_offset: usize,
    pointer: Vec<f32>, // [256]
}

struct DecodeOutput {
    high_res_mask: Vec<f32>, // [1024 * 1024] logits
    iou: f32,
    object_score_logit: f32,
    object_pointer: Vec<f32>, // [256]
}

static SAM2_CACHE: OnceLock<Mutex<Option<Sam2Bundle>>> = OnceLock::new();
static PREVIEW_CACHE: OnceLock<Mutex<Option<CachedPreviewFrame>>> = OnceLock::new();

pub fn unload_sessions() {
    if let Some(m) = SAM2_CACHE.get() {
        if let Ok(mut guard) = m.lock() {
            *guard = None;
        }
    }
    if let Some(m) = PREVIEW_CACHE.get() {
        if let Ok(mut guard) = m.lock() {
            *guard = None;
        }
    }
}

pub fn resolve_tracker_dir() -> Result<PathBuf, AppError> {
    let dl = crate::models_dl::video_tracker_dir();
    if crate::models_dl::video_tracker_installed_in(&dl) {
        return Ok(dl);
    }
    let bundled = crate::portable::app_dir()
        .join("models")
        .join(crate::models_dl::VIDEO_TRACKER_DIR);
    if crate::models_dl::video_tracker_installed_in(&bundled) {
        return Ok(bundled);
    }
    Err(AppError::ModelMissing(
        "SAM 2.1 Tiny video tracker is not downloaded yet. Download it in Settings > System or from the video bar.".into(),
    ))
}

fn load_bundle_from_dir(dir: &Path) -> Result<Sam2Bundle, AppError> {
    let constants_raw = std::fs::read_to_string(dir.join("constants.json"))
        .map_err(|e| AppError::Io(format!("Couldn't read SAM 2.1 constants.json: {e}")))?;
    let constants: Sam2Constants = serde_json::from_str(&constants_raw)
        .map_err(|e| AppError::Io(format!("Invalid SAM 2.1 constants.json: {e}")))?;
    if constants.memory_temporal_positional_encoding.len() < NUM_MASKMEM {
        return Err(AppError::Io("SAM 2.1 constants.json temporal PE table is incomplete.".into()));
    }

    let vision_encoder = GraphSession::open(dir.join("vision_encoder.onnx"))?;
    let mask_decoder = GraphSession::open(dir.join("mask_decoder.onnx"))?;
    let memory_encoder = GraphSession::open(dir.join("memory_encoder.onnx"))?;
    let memory_attention = GraphSession::open(dir.join("memory_attention.onnx"))?;
    let pointer_tpos = GraphSession::open(dir.join("pointer_tpos.onnx"))?;

    Ok(Sam2Bundle {
        dir: dir.to_path_buf(),
        constants,
        vision_encoder,
        mask_decoder,
        memory_encoder,
        memory_attention,
        pointer_tpos,
    })
}

fn with_bundle<T>(dir: &Path, f: impl FnOnce(&mut Sam2Bundle) -> Result<T, AppError>) -> Result<T, AppError> {
    let lock = SAM2_CACHE.get_or_init(|| Mutex::new(None));
    let mut guard = lock
        .lock()
        .map_err(|_| AppError::InferenceFailed("SAM 2.1 session lock poisoned".into()))?;
    let needs_load = match guard.as_ref() {
        Some(b) => b.dir != dir,
        None => true,
    };
    if needs_load {
        *guard = None;
        let bundle = load_bundle_from_dir(dir)?;
        *guard = Some(bundle);
    }
    crate::inference::touch_activity();
    let bundle = guard.as_mut().expect("bundle loaded above");
    let res = f(bundle);
    crate::inference::touch_activity();
    res
}

fn preprocess_frame_rgb(rgb: &RgbImage, mean: &[f32; 3], std: &[f32; 3]) -> Vec<f32> {
    let resized = if rgb.width() == IMAGE_SIZE as u32 && rgb.height() == IMAGE_SIZE as u32 {
        rgb.clone()
    } else {
        image::imageops::resize(rgb, IMAGE_SIZE as u32, IMAGE_SIZE as u32, FilterType::Triangle)
    };
    let plane = IMAGE_SIZE * IMAGE_SIZE;
    let mut data = vec![0f32; 3 * plane];
    let raw = resized.as_raw();
    for i in 0..plane {
        let base = i * 3;
        data[i] = (raw[base] as f32 / 255.0 - mean[0]) / std[0];
        data[plane + i] = (raw[base + 1] as f32 / 255.0 - mean[1]) / std[1];
        data[2 * plane + i] = (raw[base + 2] as f32 / 255.0 - mean[2]) / std[2];
    }
    data
}

/// Permutes `[1, 256, 64, 64]` (NCHW) to `[4096, 1, 256]` (HW, B, C) for memory_attention.
fn nchw_to_hwbc(src: &[f32]) -> Vec<f32> {
    let mut out = vec![0f32; FEAT_TOKENS * HIDDEN_DIM];
    for c in 0..HIDDEN_DIM {
        let c_off = c * FEAT_TOKENS;
        for hw in 0..FEAT_TOKENS {
            out[hw * HIDDEN_DIM + c] = src[c_off + hw];
        }
    }
    out
}

impl Sam2Bundle {
    fn backend_summary(&self) -> &'static str {
        // Vision encoder dominates runtime; report its backend.
        self.vision_encoder.backend
    }

    fn encode_vision(&mut self, rgb: &RgbImage) -> Result<VisionFeatures, AppError> {
        let pixel_values = preprocess_frame_rgb(rgb, &self.constants.image_mean, &self.constants.image_std);
        self.vision_encoder.run_with_fallback(|session| {
            let input = Tensor::from_array(([1usize, 3, IMAGE_SIZE, IMAGE_SIZE], pixel_values.clone()))
                .map_err(|e| AppError::InferenceFailed(format!("vision_encoder input: {e}")))?;
            let outputs = session
                .run(ort::inputs!["pixel_values" => input])
                .map_err(|e| AppError::InferenceFailed(format!("vision_encoder run: {e}")))?;

            let get = |name: &str| -> Result<Vec<f32>, AppError> {
                let val = outputs
                    .get(name)
                    .ok_or_else(|| AppError::InferenceFailed(format!("vision_encoder missing {name}")))?;
                let (_, slice) = val
                    .try_extract_tensor::<f32>()
                    .map_err(|e| AppError::InferenceFailed(format!("extract {name}: {e}")))?;
                Ok(slice.to_vec())
            };

            Ok(VisionFeatures {
                feats0: get("feats0")?,
                feats1: get("feats1")?,
                feats2: get("feats2")?,
                feats2_no_mem: get("feats2_no_mem")?,
                vision_pos_embed: get("vision_pos_embed")?,
            })
        })
    }

    fn decode_mask(
        &mut self,
        feats: &VisionFeatures,
        feats2_cond: &[f32],
        points: &[VideoPromptPoint],
    ) -> Result<DecodeOutput, AppError> {
        let (num_pts, pt_coords, pt_labels) = if points.is_empty() {
            // Tracked frame: single padding point with label -1.
            (1usize, vec![0.0f32, 0.0f32], vec![-1i32])
        } else {
            let mut coords = Vec::with_capacity(points.len() * 2);
            let mut labels = Vec::with_capacity(points.len());
            for p in points {
                coords.push(p.x.clamp(0.0, 1.0) * IMAGE_SIZE as f32);
                coords.push(p.y.clamp(0.0, 1.0) * IMAGE_SIZE as f32);
                labels.push(if p.label > 0 { 1 } else { 0 });
            }
            (points.len(), coords, labels)
        };

        self.mask_decoder.run_with_fallback(|session| {
            let t_f0 = Tensor::from_array(([1usize, 32, 256, 256], feats.feats0.clone()))
                .map_err(|e| AppError::InferenceFailed(format!("feats0: {e}")))?;
            let t_f1 = Tensor::from_array(([1usize, 64, 128, 128], feats.feats1.clone()))
                .map_err(|e| AppError::InferenceFailed(format!("feats1: {e}")))?;
            let t_f2 = Tensor::from_array(([1usize, 256, 64, 64], feats2_cond.to_vec()))
                .map_err(|e| AppError::InferenceFailed(format!("feats2_cond: {e}")))?;
            let t_pts = Tensor::from_array(([1usize, 1, num_pts, 2], pt_coords.clone()))
                .map_err(|e| AppError::InferenceFailed(format!("input_points: {e}")))?;
            let t_lbl = Tensor::from_array(([1usize, 1, num_pts], pt_labels.clone()))
                .map_err(|e| AppError::InferenceFailed(format!("input_labels: {e}")))?;

            let outputs = session
                .run(ort::inputs![
                    "feats0" => t_f0,
                    "feats1" => t_f1,
                    "feats2_cond" => t_f2,
                    "input_points" => t_pts,
                    "input_labels" => t_lbl
                ])
                .map_err(|e| AppError::InferenceFailed(format!("mask_decoder run: {e}")))?;

            let extract = |name: &str| -> Result<Vec<f32>, AppError> {
                let val = outputs
                    .get(name)
                    .ok_or_else(|| AppError::InferenceFailed(format!("mask_decoder missing {name}")))?;
                let (_, slice) = val
                    .try_extract_tensor::<f32>()
                    .map_err(|e| AppError::InferenceFailed(format!("extract {name}: {e}")))?;
                Ok(slice.to_vec())
            };

            let high_res_mask = extract("high_res_mask")?;
            let iou_vec = extract("iou")?;
            let score_vec = extract("object_score_logits")?;
            let object_pointer = extract("object_pointer")?;

            Ok(DecodeOutput {
                high_res_mask,
                iou: iou_vec.first().copied().unwrap_or(0.0),
                object_score_logit: score_vec.first().copied().unwrap_or(1.0),
                object_pointer,
            })
        })
    }

    fn encode_memory(
        &mut self,
        feats2: &[f32],
        high_res_mask: &[f32],
        object_score_logit: f32,
        binarize: bool,
    ) -> Result<(Vec<f32>, Vec<f32>), AppError> {
        let bin_val = if binarize { 1.0f32 } else { 0.0f32 };
        self.memory_encoder.run_with_fallback(|session| {
            let t_f2 = Tensor::from_array(([1usize, 256, 64, 64], feats2.to_vec()))
                .map_err(|e| AppError::InferenceFailed(format!("mem feats2: {e}")))?;
            let t_mask = Tensor::from_array(([1usize, 1, IMAGE_SIZE, IMAGE_SIZE], high_res_mask.to_vec()))
                .map_err(|e| AppError::InferenceFailed(format!("mem mask: {e}")))?;
            let t_score = Tensor::from_array(([1usize, 1], vec![object_score_logit]))
                .map_err(|e| AppError::InferenceFailed(format!("mem score: {e}")))?;
            let t_bin = Tensor::from_array((Vec::<usize>::new(), vec![bin_val]))
                .map_err(|e| AppError::InferenceFailed(format!("mem binarize: {e}")))?;

            let outputs = session
                .run(ort::inputs![
                    "feats2" => t_f2,
                    "high_res_mask" => t_mask,
                    "object_score_logits" => t_score,
                    "binarize" => t_bin
                ])
                .map_err(|e| AppError::InferenceFailed(format!("memory_encoder run: {e}")))?;

            let (_, tok) = outputs
                .get("memory_tokens")
                .ok_or_else(|| AppError::InferenceFailed("missing memory_tokens".into()))?
                .try_extract_tensor::<f32>()
                .map_err(|e| AppError::InferenceFailed(format!("extract memory_tokens: {e}")))?;
            let (_, pos) = outputs
                .get("memory_pos")
                .ok_or_else(|| AppError::InferenceFailed("missing memory_pos".into()))?
                .try_extract_tensor::<f32>()
                .map_err(|e| AppError::InferenceFailed(format!("extract memory_pos: {e}")))?;
            Ok((tok.to_vec(), pos.to_vec()))
        })
    }

    fn pointer_tpos_embed(&mut self, normalized_diffs: &[f32]) -> Result<Vec<f32>, AppError> {
        let count = normalized_diffs.len();
        self.pointer_tpos.run_with_fallback(|session| {
            let t_diff = Tensor::from_array(([count], normalized_diffs.to_vec()))
                .map_err(|e| AppError::InferenceFailed(format!("pointer_tpos input: {e}")))?;
            let outputs = session
                .run(ort::inputs!["normalized_diffs" => t_diff])
                .map_err(|e| AppError::InferenceFailed(format!("pointer_tpos run: {e}")))?;
            let (_, data) = outputs
                .get("pointer_pos")
                .ok_or_else(|| AppError::InferenceFailed("missing pointer_pos".into()))?
                .try_extract_tensor::<f32>()
                .map_err(|e| AppError::InferenceFailed(format!("extract pointer_pos: {e}")))?;
            Ok(data.to_vec())
        })
    }

    fn attend_memory(
        &mut self,
        feats: &VisionFeatures,
        cond_mem: &FrameMemory,
        recent_mems: &VecDeque<FrameMemory>,
        pointers: &VecDeque<PointerMemory>,
        current_step: usize,
        total_steps: usize,
    ) -> Result<Vec<f32>, AppError> {
        let cur_vis = nchw_to_hwbc(&feats.feats2);
        let cur_pos = nchw_to_hwbc(&feats.vision_pos_embed);

        let mut memory = vec![0f32; TOTAL_MEM_TOKENS * MEM_DIM];
        let mut memory_pos = vec![0f32; TOTAL_MEM_TOKENS * MEM_DIM];

        let tpe = &self.constants.memory_temporal_positional_encoding;
        let block_elems = FEAT_TOKENS * MEM_DIM;

        // Helper to copy one spatial memory block + add its temporal positional encoding row.
        let copy_block = |dst_slot: usize,
                          src: &FrameMemory,
                          tpe_row: &[f32],
                          mem_buf: &mut [f32],
                          pos_buf: &mut [f32]| {
            let base = dst_slot * block_elems;
            mem_buf[base..base + block_elems].copy_from_slice(&src.tokens);
            for tok in 0..FEAT_TOKENS {
                let t_off = tok * MEM_DIM;
                for d in 0..MEM_DIM {
                    pos_buf[base + t_off + d] = src.pos[t_off + d] + tpe_row[d];
                }
            }
        };

        // Block 0: conditioning (seed) frame uses temporal-PE row 6.
        copy_block(0, cond_mem, &tpe[6], &mut memory, &mut memory_pos);

        // Blocks 1..7: up to 6 recent tracked frames; pad by duplicating the most recent.
        for slot in 0..(NUM_MASKMEM - 1) {
            let src = if slot < recent_mems.len() {
                &recent_mems[recent_mems.len() - 1 - slot]
            } else {
                recent_mems.back().unwrap_or(cond_mem)
            };
            let diff = current_step.saturating_sub(src.frame_offset).clamp(1, 6);
            let pe_row = if src.frame_offset == cond_mem.frame_offset && recent_mems.is_empty() {
                &tpe[6]
            } else {
                &tpe[diff - 1]
            };
            copy_block(slot + 1, src, pe_row, &mut memory, &mut memory_pos);
        }

        // 16 object pointers split into 4x64 tokens each (64 tokens total), padded by duplication.
        let denom = (total_steps.min(MAX_OBJ_PTRS).saturating_sub(1)).max(1) as f32;
        let mut ptr_list: Vec<&PointerMemory> = Vec::with_capacity(MAX_OBJ_PTRS);
        let mut diffs = Vec::with_capacity(MAX_OBJ_PTRS);
        for i in 0..MAX_OBJ_PTRS {
            let pm = if i < pointers.len() {
                &pointers[pointers.len() - 1 - i]
            } else {
                pointers.back().expect("at least one conditioning object pointer")
            };
            ptr_list.push(pm);
            let diff = current_step.saturating_sub(pm.frame_offset) as f32;
            diffs.push((diff / denom).min(1.0));
        }

        let ptr_tpos = self.pointer_tpos_embed(&diffs)?; // [16 * 64]
        let ptr_base_tok = NUM_MASKMEM * FEAT_TOKENS;
        for (p_idx, pm) in ptr_list.iter().enumerate() {
            let pos_slice = &ptr_tpos[p_idx * MEM_DIM..(p_idx + 1) * MEM_DIM];
            for chunk in 0..4 {
                let dst_off = (ptr_base_tok + p_idx * 4 + chunk) * MEM_DIM;
                let src_off = chunk * MEM_DIM;
                memory[dst_off..dst_off + MEM_DIM].copy_from_slice(&pm.pointer[src_off..src_off + MEM_DIM]);
                memory_pos[dst_off..dst_off + MEM_DIM].copy_from_slice(pos_slice);
            }
        }

        self.memory_attention.run_with_fallback(|session| {
            let t_vis = Tensor::from_array(([FEAT_TOKENS, 1, HIDDEN_DIM], cur_vis.clone()))
                .map_err(|e| AppError::InferenceFailed(format!("ma vis: {e}")))?;
            let t_vpos = Tensor::from_array(([FEAT_TOKENS, 1, HIDDEN_DIM], cur_pos.clone()))
                .map_err(|e| AppError::InferenceFailed(format!("ma vpos: {e}")))?;
            let t_mem = Tensor::from_array(([TOTAL_MEM_TOKENS, 1, MEM_DIM], memory.clone()))
                .map_err(|e| AppError::InferenceFailed(format!("ma mem: {e}")))?;
            let t_mpos = Tensor::from_array(([TOTAL_MEM_TOKENS, 1, MEM_DIM], memory_pos.clone()))
                .map_err(|e| AppError::InferenceFailed(format!("ma mpos: {e}")))?;

            let outputs = session
                .run(ort::inputs![
                    "current_vision_features" => t_vis,
                    "current_vision_position_embeddings" => t_vpos,
                    "memory" => t_mem,
                    "memory_pos" => t_mpos
                ])
                .map_err(|e| AppError::InferenceFailed(format!("memory_attention run: {e}")))?;
            let (_, data) = outputs
                .get("conditioned_feats")
                .ok_or_else(|| AppError::InferenceFailed("missing conditioned_feats".into()))?
                .try_extract_tensor::<f32>()
                .map_err(|e| AppError::InferenceFailed(format!("extract conditioned_feats: {e}")))?;
            Ok(data.to_vec())
        })
    }
}

/// Converts SAM 2.1 `1024×1024` logit map into a frame-sized `0..=255` alpha mask
/// with fast edge-guided cleanup so boundaries hug the subject cleanly.
fn logits_to_alpha_mask(logits: &[f32], rgb: &RgbImage, object_score_logit: f32) -> Vec<u8> {
    let w = rgb.width() as usize;
    let h = rgb.height() as usize;
    if object_score_logit <= 0.0 {
        return vec![0u8; w * h];
    }

    // Sigmoid on 1024x1024 logits -> Luma8 -> resize to frame dimensions.
    let mut prob_1024 = vec![0u8; IMAGE_SIZE * IMAGE_SIZE];
    for (dst, &logit) in prob_1024.iter_mut().zip(logits.iter()) {
        // Slightly sharpen logits around 0 for crisp matting transitions.
        let p = 1.0 / (1.0 + (-logit).exp());
        *dst = (p.clamp(0.0, 1.0) * 255.0).round() as u8;
    }
    let mask_1024 = ImageBuffer::<image::Luma<u8>, Vec<u8>>::from_raw(
        IMAGE_SIZE as u32,
        IMAGE_SIZE as u32,
        prob_1024,
    )
    .expect("1024x1024 mask buffer");
    let resized = image::imageops::resize(&mask_1024, w as u32, h as u32, FilterType::Triangle);

    // Fast edge-guided filter using the RGB frame luminance as guide.
    let mut guide = vec![0f32; w * h];
    let mut p = vec![0f32; w * h];
    let raw_rgb = rgb.as_raw();
    let raw_mask = resized.as_raw();
    for i in 0..(w * h) {
        let base = i * 3;
        guide[i] = (0.299 * raw_rgb[base] as f32
            + 0.587 * raw_rgb[base + 1] as f32
            + 0.114 * raw_rgb[base + 2] as f32)
            / 255.0;
        p[i] = raw_mask[i] as f32 / 255.0;
    }
    let refined = crate::refiner::guided_filter(&guide, &p, w, h, 3, 1e-3);

    refined
        .into_iter()
        .map(|v| {
            // Suppress tiny alpha haze (< 4%) and snap solid interior (> 97%).
            if v < 0.04 {
                0
            } else if v > 0.97 {
                255
            } else {
                (v.clamp(0.0, 1.0) * 255.0).round() as u8
            }
        })
        .collect()
}

/// Computes the tight union bounding box `(x, y, width, height)` across all masks
/// so animated WebP auto-crop never jitters from frame to frame.
pub fn compute_union_bbox(masks: &[Vec<u8>], width: u32, height: u32) -> (u32, u32, u32, u32) {
    let mut min_x = width;
    let mut min_y = height;
    let mut max_x = 0u32;
    let mut max_y = 0u32;
    let mut any = false;
    let w = width as usize;
    let h = height as usize;

    for mask in masks {
        for y in 0..h {
            let row = y * w;
            for x in 0..w {
                if mask[row + x] > 8 {
                    any = true;
                    if (x as u32) < min_x {
                        min_x = x as u32;
                    }
                    if (y as u32) < min_y {
                        min_y = y as u32;
                    }
                    if (x as u32) > max_x {
                        max_x = x as u32;
                    }
                    if (y as u32) > max_y {
                        max_y = y as u32;
                    }
                }
            }
        }
    }

    if !any {
        return (0, 0, width, height);
    }
    let pad = 2u32;
    let x0 = min_x.saturating_sub(pad);
    let y0 = min_y.saturating_sub(pad);
    let x1 = (max_x + 1 + pad).min(width);
    let y1 = (max_y + 1 + pad).min(height);
    // Keep even dimensions (better for WebP/video codecs) when possible.
    let cw = (x1 - x0).max(2);
    let ch = (y1 - y0).max(2);
    (x0, y0, cw, ch)
}

/// Runs SAM 2.1 Tiny (`vision_encoder` once + `mask_decoder` per prompt set) on a
/// single RGB crop, returning one `0.0..=1.0` alpha mask per prompt set plus the
/// active backend label.
pub fn sam2_segment_crop_with_dir(
    tracker_dir: &Path,
    crop_rgb: &RgbImage,
    prompt_sets: &[&[VideoPromptPoint]],
) -> Result<(Vec<Vec<f32>>, &'static str), AppError> {
    if prompt_sets.is_empty() || prompt_sets.iter().any(|s| s.is_empty()) {
        return Err(AppError::Io("At least one prompt point is required.".into()));
    }
    let (decoded_list, backend) = with_bundle(tracker_dir, |bundle| {
        let features = bundle.encode_vision(crop_rgb)?;
        let mut out = Vec::with_capacity(prompt_sets.len());
        for pts in prompt_sets {
            let d = bundle.decode_mask(&features, &features.feats2_no_mem, pts)?;
            out.push(d);
        }
        Ok((out, bundle.backend_summary()))
    })?;
    crate::inference::record_backend(backend);

    let masks = decoded_list
        .into_iter()
        .map(|dec| {
            let alpha_u8 = logits_to_alpha_mask(&dec.high_res_mask, crop_rgb, dec.object_score_logit);
            alpha_u8.into_iter().map(|v| v as f32 / 255.0).collect()
        })
        .collect();
    Ok((masks, backend))
}

/// Fast O(N) separable morphological erosion or dilation on a binary `0`/`1` plane.
fn morph_binary_box(src: &[u8], w: usize, h: usize, radius: usize, dilate: bool) -> Vec<u8> {
    if radius == 0 || w == 0 || h == 0 {
        return src.to_vec();
    }
    let mut tmp = vec![0u8; w * h];
    let mut dst = vec![0u8; w * h];

    // Horizontal pass using running sum of active (1) pixels.
    for y in 0..h {
        let row = y * w;
        let mut sum = 0usize;
        let mut count = 0usize;
        let r_end = radius.min(w - 1);
        for x in 0..=r_end {
            sum += usize::from(src[row + x] > 0);
            count += 1;
        }
        for x in 0..w {
            tmp[row + x] = if dilate {
                u8::from(sum > 0)
            } else {
                u8::from(sum == count)
            };
            let add_x = x + radius + 1;
            if add_x < w {
                sum += usize::from(src[row + add_x] > 0);
                count += 1;
            }
            if x >= radius {
                sum -= usize::from(src[row + x - radius] > 0);
                count -= 1;
            }
        }
    }

    // Vertical pass.
    for x in 0..w {
        let mut sum = 0usize;
        let mut count = 0usize;
        let r_end = radius.min(h - 1);
        for y in 0..=r_end {
            sum += usize::from(tmp[y * w + x] > 0);
            count += 1;
        }
        for y in 0..h {
            dst[y * w + x] = if dilate {
                u8::from(sum > 0)
            } else {
                u8::from(sum == count)
            };
            let add_y = y + radius + 1;
            if add_y < h {
                sum += usize::from(tmp[add_y * w + x] > 0);
                count += 1;
            }
            if y >= radius {
                sum -= usize::from(tmp[(y - radius) * w + x] > 0);
                count -= 1;
            }
        }
    }

    dst
}

/// Renders a crisp, resolution-scaled subject preview overlay: a bright cyan
/// outline (~2-4px depending on resolution), a subtle dark outer contrast halo
/// so the contour stays legible on bright and dark footage, and a light blue
/// interior tint so details remain visible underneath.
pub fn render_mask_outline_overlay(alpha: &[u8], width: u32, height: u32) -> RgbaImage {
    let w = width as usize;
    let h = height as usize;
    let n = w * h;
    let mut overlay = RgbaImage::new(width, height);
    if n == 0 || alpha.len() < n {
        return overlay;
    }

    let inside: Vec<u8> = alpha.iter().take(n).map(|&a| u8::from(a > 24)).collect();
    let stroke_r = ((width.max(height) as f32 / 340.0).round() as usize).clamp(2, 5);
    let halo_r = (stroke_r / 2).max(1);

    let inner_core = morph_binary_box(&inside, w, h, stroke_r, false);
    let outer_halo = morph_binary_box(&inside, w, h, halo_r, true);

    for y in 0..h {
        let row = y * w;
        for x in 0..w {
            let idx = row + x;
            let px = if inside[idx] > 0 {
                if inner_core[idx] == 0 {
                    // High-contrast bright cyan outline right inside the silhouette edge.
                    Rgba([96, 232, 255, 252])
                } else {
                    // Subtle translucent interior tint so the user can inspect subject edges.
                    let a = alpha[idx] as u32;
                    Rgba([92, 168, 255, ((a * 54) / 255) as u8])
                }
            } else if outer_halo[idx] > 0 {
                // Dark contrast rim just outside the outline for visibility on bright backgrounds.
                Rgba([10, 16, 28, 195])
            } else {
                continue;
            };
            overlay.put_pixel(x as u32, y as u32, px);
        }
    }
    overlay
}

/// Encodes RGBA frames into a single animated transparent WebP byte buffer via `libwebp`,
/// honoring individual per-frame durations in milliseconds.
pub fn encode_animated_webp_with_durations(
    frames: &[RgbaImage],
    durations_ms: &[u32],
    quality: f32,
    lossless: bool,
    loop_forever: bool,
) -> Result<Vec<u8>, AppError> {
    if frames.is_empty() {
        return Err(AppError::Io("No video frames to encode.".into()));
    }
    let (w, h) = frames[0].dimensions();
    let mut opts = EncoderOptions::default();
    opts.anim_params = AnimParams {
        loop_count: if loop_forever { 0 } else { 1 },
    };
    opts.minimize_size = false;
    opts.kmin = 3;
    opts.kmax = 5;
    opts.encoding_config = Some(EncodingConfig {
        quality: quality.clamp(1.0, 100.0),
        encoding_type: if lossless {
            EncodingType::Lossless
        } else {
            EncodingType::Lossy(LossyEncodingConfig {
                alpha_compression: true,
                alpha_filtering: 1,
                alpha_quality: quality.clamp(50.0, 100.0) as usize,
                ..Default::default()
            })
        },
        ..Default::default()
    });

    let mut encoder = Encoder::new_with_options((w, h), opts)
        .map_err(|e| AppError::Io(format!("Failed to initialize WebP animation encoder: {e:?}")))?;

    let mut ts: i32 = 0;
    for (idx, frame) in frames.iter().enumerate() {
        encoder
            .add_frame(frame.as_raw(), ts)
            .map_err(|e| AppError::Io(format!("Failed to encode WebP frame {idx}: {e:?}")))?;
        let dur = durations_ms.get(idx).copied().unwrap_or(67).clamp(16, 10_000) as i32;
        ts = ts.saturating_add(dur);
    }
    let webp_data = encoder
        .finalize(ts)
        .map_err(|e| AppError::Io(format!("Failed to finalize animated WebP: {e:?}")))?;
    Ok(webp_data.to_vec())
}

/// Encodes RGBA frames into a single animated transparent WebP byte buffer via `libwebp`
/// at a constant frame rate.
pub fn encode_animated_webp(
    frames: &[RgbaImage],
    fps: f32,
    quality: f32,
    lossless: bool,
    loop_forever: bool,
) -> Result<Vec<u8>, AppError> {
    let frame_ms = (1000.0 / fps.clamp(1.0, 60.0)).round().max(16.0) as u32;
    let durations = vec![frame_ms; frames.len()];
    encode_animated_webp_with_durations(frames, &durations, quality, lossless, loop_forever)
}

// ---------- Animated GIF & WebP Support ----------

/// Composites an RGBA frame over neutral mid-gray RGB so SAM 2.1 receives clean
/// color features even if the source GIF/WebP already contains transparent regions.
fn rgba_to_sam_rgb(rgba: &RgbaImage) -> RgbImage {
    let (w, h) = rgba.dimensions();
    let mut rgb = RgbImage::new(w, h);
    let src = rgba.as_raw();
    let dst = rgb.as_mut();
    for i in 0..(w as usize * h as usize) {
        let s = i * 4;
        let d = i * 3;
        let a = src[s + 3] as u32;
        if a == 255 {
            dst[d] = src[s];
            dst[d + 1] = src[s + 1];
            dst[d + 2] = src[s + 2];
        } else {
            let inv = 255 - a;
            dst[d] = ((src[s] as u32 * a + 128 * inv) / 255) as u8;
            dst[d + 1] = ((src[s + 1] as u32 * a + 128 * inv) / 255) as u8;
            dst[d + 2] = ((src[s + 2] as u32 * a + 128 * inv) / 255) as u8;
        }
    }
    rgb
}

/// Checks whether raw GIF or WebP bytes contain more than 1 animation frame.
pub fn is_animated_image_bytes(ext: &str, bytes: &[u8]) -> bool {
    match ext.to_ascii_lowercase().as_str() {
        "gif" => {
            if let Ok(decoder) = GifDecoder::new(Cursor::new(bytes)) {
                return decoder.into_frames().take(2).count() > 1;
            }
            false
        }
        "webp" => {
            if bytes.len() < 16 || &bytes[0..4] != b"RIFF" || &bytes[8..12] != b"WEBP" {
                return false;
            }
            if !bytes.windows(4).any(|w| w == b"ANIM") {
                return false;
            }
            if let Ok(decoder) = WebpAnimDecoder::new(bytes) {
                return decoder.into_iter().take(2).count() > 1;
            }
            false
        }
        _ => false,
    }
}

/// Decodes every composited RGBA frame and its per-frame duration (ms) from an
/// animated GIF or animated WebP buffer.
pub fn decode_animated_bytes(
    ext: &str,
    bytes: &[u8],
) -> Result<(Vec<RgbaImage>, Vec<u32>, u32, u32), AppError> {
    const MAX_FRAMES: usize = 600;
    match ext.to_ascii_lowercase().as_str() {
        "gif" => {
            let decoder = GifDecoder::new(Cursor::new(bytes))
                .map_err(|e| AppError::DecodeFailed(format!("animated GIF: {e}")))?;
            let mut frames = Vec::new();
            let mut durations = Vec::new();
            for frame_res in decoder.into_frames().take(MAX_FRAMES) {
                let frame = frame_res
                    .map_err(|e| AppError::DecodeFailed(format!("animated GIF frame: {e}")))?;
                let (num, den) = frame.delay().numer_denom_ms();
                let raw_ms = if den == 0 {
                    100
                } else {
                    (num as f64 / den as f64).round() as u32
                };
                // Browsers treat 0ms / <20ms GIF delays as 100ms by convention.
                let dur_ms = if raw_ms < 16 { 100 } else { raw_ms.min(10_000) };
                frames.push(frame.into_buffer());
                durations.push(dur_ms);
            }
            if frames.is_empty() {
                return Err(AppError::DecodeFailed("animated GIF has no frames".into()));
            }
            let (w, h) = frames[0].dimensions();
            Ok((frames, durations, w, h))
        }
        "webp" => {
            let decoder = WebpAnimDecoder::new(bytes)
                .map_err(|e| AppError::DecodeFailed(format!("animated WebP: {e:?}")))?;
            let (w, h) = decoder.dimensions();
            let mut frames = Vec::new();
            let mut durations = Vec::new();
            let mut prev_ts: i32 = 0;
            for frame in decoder.into_iter().take(MAX_FRAMES) {
                let ts = frame.timestamp();
                let dur = (ts - prev_ts).max(16).min(10_000) as u32;
                prev_ts = ts;
                let (fw, fh) = frame.dimensions();
                let img = RgbaImage::from_raw(fw, fh, frame.data().to_vec())
                    .ok_or_else(|| AppError::DecodeFailed("animated WebP frame size mismatch".into()))?;
                frames.push(img);
                durations.push(dur);
            }
            if frames.is_empty() {
                return Err(AppError::DecodeFailed("animated WebP has no frames".into()));
            }
            Ok((frames, durations, w, h))
        }
        other => Err(AppError::UnsupportedFormat(other.to_string())),
    }
}

struct DecodedAnimation {
    frames: Vec<RgbaImage>,
    durations_ms: Vec<u32>,
    width: u32,
    height: u32,
    preview_dir: PathBuf,
}

static LOADED_ANIMATIONS: OnceLock<Mutex<HashMap<String, DecodedAnimation>>> = OnceLock::new();

fn loaded_animations() -> &'static Mutex<HashMap<String, DecodedAnimation>> {
    LOADED_ANIMATIONS.get_or_init(|| Mutex::new(HashMap::new()))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AnimationProbe {
    pub is_animated: bool,
    pub format: String,
}

#[tauri::command]
pub fn probe_animated_image(path: String) -> Result<AnimationProbe, AppError> {
    let p = PathBuf::from(&path);
    let ext = p
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    if ext != "gif" && ext != "webp" {
        return Ok(AnimationProbe {
            is_animated: false,
            format: ext,
        });
    }
    let bytes = std::fs::read(&p)
        .map_err(|e| AppError::Io(format!("Couldn't inspect image file: {e}")))?;
    Ok(AnimationProbe {
        is_animated: is_animated_image_bytes(&ext, &bytes),
        format: ext,
    })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LoadedAnimationInfo {
    pub session_id: String,
    pub path: String,
    pub file_name: String,
    pub file_size: u64,
    pub format: String,
    pub width: u32,
    pub height: u32,
    pub frame_count: usize,
    pub duration_sec: f64,
    pub source_fps: f32,
    pub frame_times_ms: Vec<u32>,
    pub preview_paths: Vec<String>,
}

#[tauri::command]
pub async fn load_animated_image(
    app: tauri::AppHandle,
    path: String,
) -> Result<LoadedAnimationInfo, AppError> {
    let p = PathBuf::from(&path);
    if !p.is_file() {
        return Err(AppError::Io("That animation file couldn't be found.".into()));
    }
    let ext = p
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    let meta = std::fs::metadata(&p)
        .map_err(|e| AppError::Io(format!("Couldn't inspect animation file: {e}")))?;
    let file_size = meta.len();
    let file_name = p
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("animation")
        .to_string();

    let decoded_info = tauri::async_runtime::spawn_blocking(move || -> Result<(LoadedAnimationInfo, PathBuf), AppError> {
        let bytes = std::fs::read(&p)
            .map_err(|e| AppError::Io(format!("Couldn't read animation file: {e}")))?;
        let (frames, durations_ms, width, height) = decode_animated_bytes(&ext, &bytes)?;

        let id = NEXT_VIDEO_ID.fetch_add(1, Ordering::Relaxed);
        let session_id = format!("anim-{}-{id}", std::process::id());
        let cache_dir = crate::portable::ensure_data_dir_exists(&crate::portable::results_cache_dir())
            .map_err(AppError::Io)?;
        let preview_dir = cache_dir.join(&session_id);
        std::fs::create_dir_all(&preview_dir)
            .map_err(|e| AppError::Io(format!("Couldn't create animation preview cache: {e}")))?;

        // Write lightweight preview PNGs (capped at 960px side) for zero-flicker scrubbing.
        let mut preview_paths = Vec::with_capacity(frames.len());
        let mut frame_times_ms = Vec::with_capacity(frames.len());
        let mut acc_ms: u32 = 0;
        let max_preview = 960u32;
        for (idx, (frame, &dur)) in frames.iter().zip(durations_ms.iter()).enumerate() {
            frame_times_ms.push(acc_ms);
            acc_ms = acc_ms.saturating_add(dur);
            let out_path = preview_dir.join(format!("frame_{idx:05}.png"));
            if width.max(height) > max_preview {
                let scale = max_preview as f32 / width.max(height) as f32;
                let pw = ((width as f32 * scale).round() as u32).max(2);
                let ph = ((height as f32 * scale).round() as u32).max(2);
                let resized = image::imageops::resize(frame, pw, ph, FilterType::Triangle);
                DynamicImage::ImageRgba8(resized)
                    .save_with_format(&out_path, image::ImageFormat::Png)
                    .map_err(|e| AppError::EncodeFailed(e.to_string()))?;
            } else {
                DynamicImage::ImageRgba8(frame.clone())
                    .save_with_format(&out_path, image::ImageFormat::Png)
                    .map_err(|e| AppError::EncodeFailed(e.to_string()))?;
            }
            preview_paths.push(out_path.display().to_string());
        }

        let total_ms = acc_ms.max(16);
        let duration_sec = total_ms as f64 / 1000.0;
        let frame_count = frames.len();
        let source_fps = (frame_count as f64 / duration_sec).clamp(1.0, 60.0) as f32;

        // Replace any prior loaded animation to keep RAM bounded.
        if let Ok(mut map) = loaded_animations().lock() {
            for (_, old) in map.drain() {
                let _ = std::fs::remove_dir_all(&old.preview_dir);
            }
            map.insert(
                session_id.clone(),
                DecodedAnimation {
                    frames,
                    durations_ms,
                    width,
                    height,
                    preview_dir: preview_dir.clone(),
                },
            );
        }

        Ok((
            LoadedAnimationInfo {
                session_id,
                path,
                file_name,
                file_size,
                format: ext,
                width,
                height,
                frame_count,
                duration_sec,
                source_fps,
                frame_times_ms,
                preview_paths,
            },
            preview_dir,
        ))
    })
    .await
    .map_err(|e| AppError::Io(format!("animation load task panicked: {e}")))??;

    let (info, preview_dir) = decoded_info;
    let _ = app.asset_protocol_scope().allow_directory(&preview_dir, true);
    Ok(info)
}

// ---------- Tracking Session Management ----------

struct ActiveTrackSession {
    frames_dir: PathBuf,
    total_frames: usize,
    seed_index: usize,
    width: u32,
    height: u32,
    fps: f32,
    quality: f32,
    lossless: bool,
    loop_forever: bool,
    auto_crop: bool,
    points: Vec<VideoPromptPoint>,
}

static TRACK_SESSIONS: OnceLock<Mutex<HashMap<String, ActiveTrackSession>>> = OnceLock::new();

fn track_sessions() -> &'static Mutex<HashMap<String, ActiveTrackSession>> {
    TRACK_SESSIONS.get_or_init(|| Mutex::new(HashMap::new()))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LoadedVideoInfo {
    pub path: String,
    pub file_name: String,
    pub file_size: u64,
}

#[tauri::command]
pub fn load_video_file(app: tauri::AppHandle, path: String) -> Result<LoadedVideoInfo, AppError> {
    let p = PathBuf::from(&path);
    if !p.is_file() {
        return Err(AppError::Io("That video file couldn't be found.".into()));
    }
    let meta = std::fs::metadata(&p)
        .map_err(|e| AppError::Io(format!("Couldn't inspect video file: {e}")))?;
    // Allow Tauri's asset protocol to read this specific video file from any drive.
    let _ = app.asset_protocol_scope().allow_file(&p);
    let file_name = p
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("video.mp4")
        .to_string();
    Ok(LoadedVideoInfo {
        path,
        file_name,
        file_size: meta.len(),
    })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VideoMaskPreview {
    pub mask_path: String,
    pub width: u32,
    pub height: u32,
    pub iou: f32,
    pub coverage: f32,
    pub backend: String,
}

/// Decodes a PNG/JPEG frame sent from the WebView (or fetches an already-decoded
/// animated GIF/WebP frame from `LOADED_ANIMATIONS`), runs SAM 2.1 on the cached
/// vision features for that frame + the user's Keep/Exclude points, and writes
/// a crisp RGBA outline + tint overlay PNG inside `data/cache/`.
#[tauri::command]
pub async fn video_preview_mask(
    frame_bytes: Option<Vec<u8>>,
    frame_key: String,
    points: Vec<VideoPromptPoint>,
    anim_session_id: Option<String>,
    anim_frame_index: Option<usize>,
) -> Result<VideoMaskPreview, AppError> {
    let tracker_dir = resolve_tracker_dir()?;
    tauri::async_runtime::spawn_blocking(move || {
        // Resolve cached vision features or encode this frame once.
        let (rgb, features, width, height) = {
            let pcache = PREVIEW_CACHE.get_or_init(|| Mutex::new(None));
            let cached = pcache
                .lock()
                .ok()
                .and_then(|g| {
                    g.as_ref()
                        .filter(|c| c.frame_key == frame_key)
                        .map(|c| (c.rgb.clone(), c.features.clone(), c.width, c.height))
                });
            if let Some(hit) = cached {
                hit
            } else {
                let (rgb, w, h) = if let (Some(sid), Some(fidx)) =
                    (anim_session_id.as_deref(), anim_frame_index)
                {
                    let frame = loaded_animations()
                        .lock()
                        .map_err(|_| AppError::Io("animation cache lock poisoned".into()))?
                        .get(sid)
                        .and_then(|anim| anim.frames.get(fidx).cloned())
                        .ok_or_else(|| AppError::Io("Animation frame is no longer loaded.".into()))?;
                    let mut sam_rgb = rgba_to_sam_rgb(&frame);
                    let (fw, fh) = sam_rgb.dimensions();
                    if fw.max(fh) > 1280 {
                        let scale = 1280.0 / fw.max(fh) as f32;
                        let nw = ((fw as f32 * scale).round() as u32).max(2);
                        let nh = ((fh as f32 * scale).round() as u32).max(2);
                        sam_rgb = image::imageops::resize(&sam_rgb, nw, nh, FilterType::Triangle);
                    }
                    let (rw, rh) = sam_rgb.dimensions();
                    (sam_rgb, rw, rh)
                } else {
                    let bytes = frame_bytes.ok_or_else(|| {
                        AppError::Io("Frame image bytes are required for a new preview frame.".into())
                    })?;
                    let img = image::load_from_memory(&bytes)
                        .map_err(|e| AppError::Io(format!("Couldn't decode preview frame: {e}")))?;
                    let (w, h) = img.dimensions();
                    (img.to_rgb8(), w, h)
                };
                let feats = with_bundle(&tracker_dir, |bundle| bundle.encode_vision(&rgb))?;
                if let Ok(mut g) = pcache.lock() {
                    *g = Some(CachedPreviewFrame {
                        frame_key: frame_key.clone(),
                        width: w,
                        height: h,
                        rgb: rgb.clone(),
                        features: feats.clone(),
                    });
                }
                (rgb, feats, w, h)
            }
        };

        let (dec, backend) = with_bundle(&tracker_dir, |bundle| {
            let d = bundle.decode_mask(&features, &features.feats2_no_mem, &points)?;
            Ok((d, bundle.backend_summary()))
        })?;
        crate::inference::record_backend(backend);

        let alpha = logits_to_alpha_mask(&dec.high_res_mask, &rgb, dec.object_score_logit);
        let fg_pixels = alpha.iter().filter(|&&a| a > 127).count();
        let coverage = fg_pixels as f32 / (width.max(1) as f32 * height.max(1) as f32);

        let overlay = render_mask_outline_overlay(&alpha, width, height);

        let cache_dir = crate::portable::ensure_data_dir_exists(&crate::portable::results_cache_dir())
            .map_err(AppError::Io)?;
        let id = NEXT_VIDEO_ID.fetch_add(1, Ordering::Relaxed);
        let mask_path = cache_dir.join(format!("video-preview-mask-{id}.png"));
        DynamicImage::ImageRgba8(overlay)
            .save(&mask_path)
            .map_err(|e| AppError::Io(format!("Couldn't save preview mask: {e}")))?;

        Ok(VideoMaskPreview {
            mask_path: mask_path.display().to_string(),
            width,
            height,
            iou: dec.iou,
            coverage,
            backend: backend.to_string(),
        })
    })
    .await
    .map_err(|e| AppError::InferenceFailed(format!("preview task panicked: {e}")))?
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VideoTrackBeginArgs {
    pub total_frames: usize,
    pub seed_index: usize,
    pub width: u32,
    pub height: u32,
    pub fps: f32,
    pub quality: f32,
    pub lossless: bool,
    pub loop_forever: bool,
    pub auto_crop: bool,
    pub points: Vec<VideoPromptPoint>,
}

#[tauri::command]
pub fn video_track_begin(args: VideoTrackBeginArgs) -> Result<String, AppError> {
    if args.total_frames == 0 {
        return Err(AppError::Io("No frames selected in the trimmed clip.".into()));
    }
    if args.points.is_empty() {
        return Err(AppError::Io("Click the subject on the video first.".into()));
    }
    // Verify tracker is installed before the WebView extracts frames.
    let _ = resolve_tracker_dir()?;

    VIDEO_CANCEL.store(false, Ordering::SeqCst);
    let id = NEXT_VIDEO_ID.fetch_add(1, Ordering::Relaxed);
    let session_id = format!("vtrack-{id}");
    let frames_dir = crate::portable::ensure_data_dir_exists(
        &crate::portable::results_cache_dir().join(&session_id),
    )
    .map_err(AppError::Io)?;

    let session = ActiveTrackSession {
        frames_dir,
        total_frames: args.total_frames,
        seed_index: args.seed_index.min(args.total_frames - 1),
        width: args.width,
        height: args.height,
        fps: args.fps,
        quality: args.quality,
        lossless: args.lossless,
        loop_forever: args.loop_forever,
        auto_crop: args.auto_crop,
        points: args.points,
    };

    track_sessions()
        .lock()
        .map_err(|_| AppError::Io("video track session lock poisoned".into()))?
        .insert(session_id.clone(), session);

    Ok(session_id)
}

#[tauri::command]
pub fn video_track_push_frame(
    session_id: String,
    index: usize,
    frame_bytes: Vec<u8>,
) -> Result<(), AppError> {
    if VIDEO_CANCEL.load(Ordering::SeqCst) {
        return Err(AppError::Cancelled);
    }
    let frame_path = {
        let guard = track_sessions()
            .lock()
            .map_err(|_| AppError::Io("video track session lock poisoned".into()))?;
        let sess = guard
            .get(&session_id)
            .ok_or_else(|| AppError::Io("Video tracking session not found.".into()))?;
        sess.frames_dir.join(format!("frame_{index:05}.img"))
    };
    std::fs::write(&frame_path, frame_bytes)
        .map_err(|e| AppError::Io(format!("Couldn't buffer video frame {index}: {e}")))?;
    Ok(())
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct VideoProgressEvent {
    phase: &'static str,
    current: usize,
    total: usize,
    backend: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VideoTrackResult {
    pub result_path: String,
    pub width: u32,
    pub height: u32,
    pub frame_count: usize,
    pub file_size: u64,
    pub elapsed_ms: u64,
    pub backend: String,
}

fn emit_video_progress(
    app: &tauri::AppHandle,
    phase: &'static str,
    current: usize,
    total: usize,
    backend: &str,
) {
    let _ = app.emit(
        "video-progress",
        VideoProgressEvent {
            phase,
            current,
            total,
            backend: backend.to_string(),
        },
    );
}

/// Core bidirectional SAM 2.1 video propagation on a slice of RGB frames.
/// Split out so unit tests can exercise the full 5-graph tracking pipeline directly.
pub(crate) fn track_rgb_frames_with_bundle(
    dir: &Path,
    frames: &[RgbImage],
    seed_index: usize,
    points: &[VideoPromptPoint],
    mut on_progress: impl FnMut(usize, usize, &'static str),
) -> Result<(Vec<Vec<u8>>, &'static str), AppError> {
    let total = frames.len();
    if total == 0 {
        return Err(AppError::Io("No frames to track.".into()));
    }
    let seed_idx = seed_index.min(total - 1);

    with_bundle(dir, |bundle| {
        let backend = bundle.backend_summary();
        let mut masks: Vec<Option<Vec<u8>>> = vec![None; total];
        let mut done_count = 0usize;

        if VIDEO_CANCEL.load(Ordering::SeqCst) {
            return Err(AppError::Cancelled);
        }

        // 1. Seed frame: vision_encoder -> mask_decoder (with user points) -> memory_encoder (binarize=1)
        let seed_feats = bundle.encode_vision(&frames[seed_idx])?;
        let seed_dec = bundle.decode_mask(&seed_feats, &seed_feats.feats2_no_mem, points)?;
        let (cond_tok, cond_pos) = bundle.encode_memory(
            &seed_feats.feats2,
            &seed_dec.high_res_mask,
            seed_dec.object_score_logit,
            true,
        )?;
        let cond_mem = FrameMemory {
            frame_offset: 0,
            tokens: cond_tok,
            pos: cond_pos,
        };
        let cond_ptr = PointerMemory {
            frame_offset: 0,
            pointer: seed_dec.object_pointer,
        };

        masks[seed_idx] = Some(logits_to_alpha_mask(
            &seed_dec.high_res_mask,
            &frames[seed_idx],
            seed_dec.object_score_logit,
        ));
        done_count += 1;
        on_progress(done_count, total, bundle.backend_summary());

        // Helper to propagate along an ordered list of frame indices starting from step 1.
        let mut propagate_indices = |indices: &[usize]| -> Result<(), AppError> {
            if indices.is_empty() {
                return Ok(());
            }
            let dir_total = indices.len() + 1;
            let mut recent_mems: VecDeque<FrameMemory> = VecDeque::with_capacity(NUM_MASKMEM);
            let mut pointers: VecDeque<PointerMemory> = VecDeque::with_capacity(MAX_OBJ_PTRS);
            pointers.push_back(PointerMemory {
                frame_offset: 0,
                pointer: cond_ptr.pointer.clone(),
            });

            for (step_zero, &frame_idx) in indices.iter().enumerate() {
                if VIDEO_CANCEL.load(Ordering::SeqCst) {
                    return Err(AppError::Cancelled);
                }
                let step = step_zero + 1;
                let feats = bundle.encode_vision(&frames[frame_idx])?;
                let cond_feats = bundle.attend_memory(
                    &feats,
                    &cond_mem,
                    &recent_mems,
                    &pointers,
                    step,
                    dir_total,
                )?;
                let dec = bundle.decode_mask(&feats, &cond_feats, &[])?;
                let (mem_tok, mem_pos) = bundle.encode_memory(
                    &feats.feats2,
                    &dec.high_res_mask,
                    dec.object_score_logit,
                    false,
                )?;

                if recent_mems.len() >= NUM_MASKMEM - 1 {
                    recent_mems.pop_front();
                }
                recent_mems.push_back(FrameMemory {
                    frame_offset: step,
                    tokens: mem_tok,
                    pos: mem_pos,
                });

                if pointers.len() >= MAX_OBJ_PTRS {
                    // Always preserve conditioning pointer at index 0 if possible; drop oldest non-conditioning.
                    if pointers.len() > 1 {
                        pointers.remove(1);
                    } else {
                        pointers.pop_front();
                    }
                }
                pointers.push_back(PointerMemory {
                    frame_offset: step,
                    pointer: dec.object_pointer,
                });

                masks[frame_idx] = Some(logits_to_alpha_mask(
                    &dec.high_res_mask,
                    &frames[frame_idx],
                    dec.object_score_logit,
                ));
                done_count += 1;
                on_progress(done_count, total, bundle.backend_summary());
            }
            Ok(())
        };

        // 2. Forward propagation: seed_idx + 1 .. total
        let fwd: Vec<usize> = ((seed_idx + 1)..total).collect();
        propagate_indices(&fwd)?;

        // 3. Backward propagation (when user seeded on a frame after 0): seed_idx - 1 ..= 0
        let bwd: Vec<usize> = (0..seed_idx).rev().collect();
        propagate_indices(&bwd)?;

        let final_masks: Vec<Vec<u8>> = masks
            .into_iter()
            .map(|m| m.unwrap_or_default())
            .collect();
        let final_backend = if bundle.backend_summary() != backend {
            bundle.backend_summary()
        } else {
            backend
        };
        Ok((final_masks, final_backend))
    })
}

#[tauri::command]
pub async fn video_track_run(
    app: tauri::AppHandle,
    session_id: String,
) -> Result<VideoTrackResult, AppError> {
    let sess = track_sessions()
        .lock()
        .map_err(|_| AppError::Io("video track session lock poisoned".into()))?
        .remove(&session_id)
        .ok_or_else(|| AppError::Io("Video tracking session not found.".into()))?;

    let tracker_dir = resolve_tracker_dir()?;

    let res = tauri::async_runtime::spawn_blocking(move || {
        let start = Instant::now();
        let frames_dir = sess.frames_dir.clone();

        // Ensure buffered frames are always cleaned up when done or cancelled.
        let run_result = (|| -> Result<VideoTrackResult, AppError> {
            let mut rgb_frames: Vec<RgbImage> = Vec::with_capacity(sess.total_frames);
            for idx in 0..sess.total_frames {
                if VIDEO_CANCEL.load(Ordering::SeqCst) {
                    return Err(AppError::Cancelled);
                }
                let path = frames_dir.join(format!("frame_{idx:05}.img"));
                let bytes = std::fs::read(&path)
                    .map_err(|e| AppError::Io(format!("Missing buffered frame {idx}: {e}")))?;
                let img = image::load_from_memory(&bytes)
                    .map_err(|e| AppError::Io(format!("Couldn't decode frame {idx}: {e}")))?;
                let rgb = if img.width() != sess.width || img.height() != sess.height {
                    image::imageops::resize(&img.to_rgb8(), sess.width, sess.height, FilterType::Triangle)
                } else {
                    img.to_rgb8()
                };
                rgb_frames.push(rgb);
            }

            emit_video_progress(&app, "tracking", 0, sess.total_frames, "...");
            let (masks, backend) = track_rgb_frames_with_bundle(
                &tracker_dir,
                &rgb_frames,
                sess.seed_index,
                &sess.points,
                |cur, tot, b| emit_video_progress(&app, "tracking", cur, tot, b),
            )?;
            crate::inference::record_backend(backend);

            if VIDEO_CANCEL.load(Ordering::SeqCst) {
                return Err(AppError::Cancelled);
            }

            // Compute union bounding box if Auto-crop is enabled.
            let (cx, cy, cw, ch) = if sess.auto_crop {
                compute_union_bbox(&masks, sess.width, sess.height)
            } else {
                (0, 0, sess.width, sess.height)
            };

            emit_video_progress(&app, "encoding", 0, sess.total_frames, backend);
            let mut rgba_frames: Vec<RgbaImage> = Vec::with_capacity(sess.total_frames);
            let src_w = sess.width as usize;
            for (idx, (rgb, mask)) in rgb_frames.iter().zip(masks.iter()).enumerate() {
                if VIDEO_CANCEL.load(Ordering::SeqCst) {
                    return Err(AppError::Cancelled);
                }
                let mut out = RgbaImage::new(cw, ch);
                let raw_rgb = rgb.as_raw();
                for y in 0..ch {
                    let sy = (cy + y) as usize;
                    for x in 0..cw {
                        let sx = (cx + x) as usize;
                        let si = sy * src_w + sx;
                        let a = mask[si];
                        if a == 0 {
                            out.put_pixel(x, y, Rgba([0, 0, 0, 0]));
                        } else {
                            let b = si * 3;
                            out.put_pixel(x, y, Rgba([raw_rgb[b], raw_rgb[b + 1], raw_rgb[b + 2], a]));
                        }
                    }
                }
                rgba_frames.push(out);
                if (idx + 1) % 10 == 0 || idx + 1 == sess.total_frames {
                    emit_video_progress(&app, "encoding", idx + 1, sess.total_frames, backend);
                }
            }

            let webp_bytes = encode_animated_webp(
                &rgba_frames,
                sess.fps,
                sess.quality,
                sess.lossless,
                sess.loop_forever,
            )?;

            let cache_dir = crate::portable::ensure_data_dir_exists(&crate::portable::results_cache_dir())
                .map_err(AppError::Io)?;
            let id = NEXT_VIDEO_ID.fetch_add(1, Ordering::Relaxed);
            let result_path = cache_dir.join(format!("video-result-{id}.webp"));
            std::fs::write(&result_path, &webp_bytes)
                .map_err(|e| AppError::Io(format!("Couldn't save animated WebP result: {e}")))?;

            let elapsed_ms = start.elapsed().as_millis() as u64;
            crate::memstat::log_line(&format!(
                "[video] tracked {} frames ({}x{} -> {}x{}) in {}ms via {backend}, webp={} KB",
                sess.total_frames,
                sess.width,
                sess.height,
                cw,
                ch,
                elapsed_ms,
                webp_bytes.len() / 1024
            ));

            Ok(VideoTrackResult {
                result_path: result_path.display().to_string(),
                width: cw,
                height: ch,
                frame_count: sess.total_frames,
                file_size: webp_bytes.len() as u64,
                elapsed_ms,
                backend: backend.to_string(),
            })
        })();

        let _ = std::fs::remove_dir_all(&frames_dir);
        run_result
    })
    .await
    .map_err(|e| AppError::InferenceFailed(format!("video tracking task panicked: {e}")))??;

    Ok(res)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VideoTrackAnimationArgs {
    pub session_id: String,
    pub trim_start: f64,
    pub trim_end: f64,
    pub seed_time: f64,
    /// `0` means preserve original frames and exact source per-frame durations.
    pub target_fps: f32,
    /// `0` means preserve source resolution.
    pub max_size: u32,
    pub quality: f32,
    pub lossless: bool,
    pub loop_forever: bool,
    pub auto_crop: bool,
    pub points: Vec<VideoPromptPoint>,
}

/// Tracks a single subject across an already-loaded animated GIF or WebP,
/// preserving per-frame durations when `target_fps == 0` and respecting any
/// existing source transparency.
#[tauri::command]
pub async fn video_track_animation(
    app: tauri::AppHandle,
    args: VideoTrackAnimationArgs,
) -> Result<VideoTrackResult, AppError> {
    if args.points.is_empty() {
        return Err(AppError::Io("Click the subject on the animation first.".into()));
    }
    let tracker_dir = resolve_tracker_dir()?;
    VIDEO_CANCEL.store(false, Ordering::SeqCst);

    let (src_frames, src_durations, src_w, src_h) = {
        let map = loaded_animations()
            .lock()
            .map_err(|_| AppError::Io("animation cache lock poisoned".into()))?;
        let anim = map
            .get(&args.session_id)
            .ok_or_else(|| AppError::Io("The animation is no longer loaded. Open it again.".into()))?;
        (
            anim.frames.clone(),
            anim.durations_ms.clone(),
            anim.width,
            anim.height,
        )
    };

    let res = tauri::async_runtime::spawn_blocking(move || -> Result<VideoTrackResult, AppError> {
        let start = Instant::now();

        // Compute start time (ms) for each source frame.
        let mut start_ms = Vec::with_capacity(src_frames.len());
        let mut acc: u32 = 0;
        for &d in &src_durations {
            start_ms.push(acc);
            acc = acc.saturating_add(d);
        }
        let total_ms = acc.max(16) as f64;
        let trim_start_ms = (args.trim_start.max(0.0) * 1000.0).min(total_ms);
        let trim_end_ms = (args.trim_end.max(args.trim_start) * 1000.0)
            .clamp(trim_start_ms, total_ms);
        let seed_ms = (args.seed_time.max(0.0) * 1000.0).clamp(trim_start_ms, trim_end_ms);

        // Select frames + durations (either source cadence or constant-FPS resampled).
        let mut selected_indices: Vec<usize> = Vec::new();
        let mut selected_durs: Vec<u32> = Vec::new();
        let mut selected_times_ms: Vec<f64> = Vec::new();

        if args.target_fps <= 0.5 {
            for (idx, (&s_ms, &dur)) in start_ms.iter().zip(src_durations.iter()).enumerate() {
                let f_start = s_ms as f64;
                let f_end = f_start + dur as f64;
                if f_end > trim_start_ms && f_start <= trim_end_ms {
                    selected_indices.push(idx);
                    selected_durs.push(dur.max(16));
                    selected_times_ms.push(f_start);
                }
            }
        } else {
            let step_ms = (1000.0 / args.target_fps.clamp(1.0, 60.0) as f64).max(16.0);
            let mut t = trim_start_ms;
            let mut count = 0usize;
            while t <= trim_end_ms + 0.5 && count < 600 {
                // Find the source frame active at timestamp `t`.
                let mut best = 0usize;
                for (idx, &s_ms) in start_ms.iter().enumerate() {
                    if (s_ms as f64) <= t + 0.5 {
                        best = idx;
                    } else {
                        break;
                    }
                }
                selected_indices.push(best);
                selected_durs.push(step_ms.round().max(16.0) as u32);
                selected_times_ms.push(t);
                t += step_ms;
                count += 1;
            }
        }

        if selected_indices.is_empty() {
            selected_indices.push(0);
            selected_durs.push(src_durations.first().copied().unwrap_or(100).max(16));
            selected_times_ms.push(0.0);
        }

        // Find the selected frame closest to `seed_ms`.
        let mut seed_index = 0usize;
        let mut best_dist = f64::INFINITY;
        for (i, &t) in selected_times_ms.iter().enumerate() {
            let d = (t - seed_ms).abs();
            if d < best_dist {
                best_dist = d;
                seed_index = i;
            }
        }

        // Compute target (even) dimensions.
        let (mut out_w, mut out_h) = (src_w.max(2), src_h.max(2));
        if args.max_size > 0 && out_w.max(out_h) > args.max_size {
            let scale = args.max_size as f32 / out_w.max(out_h) as f32;
            out_w = ((out_w as f32 * scale).round() as u32).max(2);
            out_h = ((out_h as f32 * scale).round() as u32).max(2);
        }
        if out_w % 2 != 0 && out_w > 2 {
            out_w -= 1;
        }
        if out_h % 2 != 0 && out_h > 2 {
            out_h -= 1;
        }

        let total_frames = selected_indices.len();
        let mut rgba_src_frames: Vec<RgbaImage> = Vec::with_capacity(total_frames);
        let mut rgb_frames: Vec<RgbImage> = Vec::with_capacity(total_frames);
        for &src_idx in &selected_indices {
            if VIDEO_CANCEL.load(Ordering::SeqCst) {
                return Err(AppError::Cancelled);
            }
            let raw = &src_frames[src_idx];
            let resized = if raw.width() != out_w || raw.height() != out_h {
                image::imageops::resize(raw, out_w, out_h, FilterType::Triangle)
            } else {
                raw.clone()
            };
            rgb_frames.push(rgba_to_sam_rgb(&resized));
            rgba_src_frames.push(resized);
        }

        emit_video_progress(&app, "tracking", 0, total_frames, "...");
        let (masks, backend) = track_rgb_frames_with_bundle(
            &tracker_dir,
            &rgb_frames,
            seed_index,
            &args.points,
            |cur, tot, b| emit_video_progress(&app, "tracking", cur, tot, b),
        )?;
        crate::inference::record_backend(backend);

        if VIDEO_CANCEL.load(Ordering::SeqCst) {
            return Err(AppError::Cancelled);
        }

        // Combine SAM 2.1 alpha with any pre-existing source transparency.
        let mut combined_masks: Vec<Vec<u8>> = Vec::with_capacity(total_frames);
        for (src_rgba, sam_mask) in rgba_src_frames.iter().zip(masks.iter()) {
            let raw = src_rgba.as_raw();
            let merged: Vec<u8> = sam_mask
                .iter()
                .enumerate()
                .map(|(i, &sa)| {
                    let src_a = raw[i * 4 + 3] as u16;
                    ((src_a * sa as u16 + 127) / 255) as u8
                })
                .collect();
            combined_masks.push(merged);
        }

        let (cx, cy, cw, ch) = if args.auto_crop {
            compute_union_bbox(&combined_masks, out_w, out_h)
        } else {
            (0, 0, out_w, out_h)
        };

        emit_video_progress(&app, "encoding", 0, total_frames, backend);
        let mut out_frames: Vec<RgbaImage> = Vec::with_capacity(total_frames);
        let w_us = out_w as usize;
        for (idx, (src_rgba, mask)) in rgba_src_frames.iter().zip(combined_masks.iter()).enumerate() {
            if VIDEO_CANCEL.load(Ordering::SeqCst) {
                return Err(AppError::Cancelled);
            }
            let mut out = RgbaImage::new(cw, ch);
            let raw = src_rgba.as_raw();
            for y in 0..ch {
                let sy = (cy + y) as usize;
                for x in 0..cw {
                    let sx = (cx + x) as usize;
                    let si = sy * w_us + sx;
                    let a = mask[si];
                    if a == 0 {
                        out.put_pixel(x, y, Rgba([0, 0, 0, 0]));
                    } else {
                        let b = si * 4;
                        out.put_pixel(x, y, Rgba([raw[b], raw[b + 1], raw[b + 2], a]));
                    }
                }
            }
            out_frames.push(out);
            if (idx + 1) % 10 == 0 || idx + 1 == total_frames {
                emit_video_progress(&app, "encoding", idx + 1, total_frames, backend);
            }
        }

        let webp_bytes = encode_animated_webp_with_durations(
            &out_frames,
            &selected_durs,
            args.quality,
            args.lossless,
            args.loop_forever,
        )?;

        let cache_dir = crate::portable::ensure_data_dir_exists(&crate::portable::results_cache_dir())
            .map_err(AppError::Io)?;
        let id = NEXT_VIDEO_ID.fetch_add(1, Ordering::Relaxed);
        let result_path = cache_dir.join(format!("video-result-{id}.webp"));
        std::fs::write(&result_path, &webp_bytes)
            .map_err(|e| AppError::Io(format!("Couldn't save animated WebP result: {e}")))?;

        let elapsed_ms = start.elapsed().as_millis() as u64;
        crate::memstat::log_line(&format!(
            "[video] tracked animation {} frames ({}x{} -> {}x{}) in {}ms via {backend}, webp={} KB",
            total_frames,
            out_w,
            out_h,
            cw,
            ch,
            elapsed_ms,
            webp_bytes.len() / 1024
        ));

        Ok(VideoTrackResult {
            result_path: result_path.display().to_string(),
            width: cw,
            height: ch,
            frame_count: total_frames,
            file_size: webp_bytes.len() as u64,
            elapsed_ms,
            backend: backend.to_string(),
        })
    })
    .await
    .map_err(|e| AppError::InferenceFailed(format!("animation tracking task panicked: {e}")))??;

    Ok(res)
}

#[tauri::command]
pub fn video_track_cancel() {
    VIDEO_CANCEL.store(true, Ordering::SeqCst);
}

#[tauri::command]
pub fn export_video_webp(result_path: String, output_path: String) -> Result<String, AppError> {
    let src = PathBuf::from(&result_path);
    if !src.is_file() {
        return Err(AppError::Io("No animated WebP result is ready to save.".into()));
    }
    std::fs::copy(&src, &output_path)
        .map_err(|e| AppError::Io(format!("Couldn't write WebP file: {e}")))?;
    Ok(output_path)
}

#[tauri::command]
pub fn clear_video_session() {
    VIDEO_CANCEL.store(true, Ordering::SeqCst);
    if let Some(m) = PREVIEW_CACHE.get() {
        if let Ok(mut g) = m.lock() {
            *g = None;
        }
    }
    if let Ok(mut map) = track_sessions().lock() {
        for (_, sess) in map.drain() {
            let _ = std::fs::remove_dir_all(&sess.frames_dir);
        }
    }
    if let Ok(mut map) = loaded_animations().lock() {
        for (_, anim) in map.drain() {
            let _ = std::fs::remove_dir_all(&anim.preview_dir);
        }
    }
    // Clean up cached video preview/result files inside data/cache/.
    let cache_dir = crate::portable::results_cache_dir();
    if let Ok(entries) = std::fs::read_dir(&cache_dir) {
        for entry in entries.flatten() {
            let name = entry.file_name();
            let s = name.to_string_lossy();
            if s.starts_with("video-preview-mask-") || s.starts_with("video-result-") {
                let _ = std::fs::remove_file(entry.path());
            } else if s.starts_with("vtrack-") || s.starts_with("anim-") {
                let _ = std::fs::remove_dir_all(entry.path());
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn outline_overlay_draws_bright_contour_dark_halo_and_light_interior() {
        let (w, h) = (128u32, 128u32);
        let mut alpha = vec![0u8; (w * h) as usize];
        for y in 30..98 {
            for x in 30..98 {
                alpha[(y * w + x) as usize] = 255;
            }
        }
        let overlay = render_mask_outline_overlay(&alpha, w, h);
        // Right inside edge -> bright cyan outline (alpha 252)
        let edge_px = overlay.get_pixel(30, 64).0;
        assert_eq!(edge_px[3], 252);
        assert!(edge_px[2] > 240);
        // Deep interior -> light translucent tint (alpha ~54)
        let center_px = overlay.get_pixel(64, 64).0;
        assert!(center_px[3] > 30 && center_px[3] < 80);
        // Just outside edge -> dark contrast halo
        let halo_px = overlay.get_pixel(29, 64).0;
        assert_eq!(halo_px[3], 195);
        assert!(halo_px[0] < 30 && halo_px[1] < 30);
        // Far outside -> completely transparent
        assert_eq!(overlay.get_pixel(5, 5).0[3], 0);
    }

    #[test]
    fn animated_gif_and_webp_probe_and_decode_preserve_frames() {
        // 1. Build a 3-frame animated WebP with variable durations and verify probe + decode.
        let mut f1 = RgbaImage::from_pixel(48, 48, Rgba([200, 40, 40, 255]));
        let mut f2 = RgbaImage::from_pixel(48, 48, Rgba([40, 200, 40, 255]));
        let f3 = RgbaImage::from_pixel(48, 48, Rgba([40, 40, 200, 255]));
        f1.put_pixel(0, 0, Rgba([0, 0, 0, 0]));
        f2.put_pixel(1, 1, Rgba([0, 0, 0, 0]));
        let webp_bytes = encode_animated_webp_with_durations(&[f1.clone(), f2.clone(), f3], &[80, 140, 200], 90.0, true, true)
            .expect("encode animated webp");
        assert!(is_animated_image_bytes("webp", &webp_bytes));
        let (dec_frames, dec_durs, dw, dh) =
            decode_animated_bytes("webp", &webp_bytes).expect("decode animated webp");
        assert_eq!((dw, dh), (48, 48));
        assert_eq!(dec_frames.len(), 3);
        assert_eq!(dec_durs, vec![80, 140, 200]);

        // 2. Single-frame still WebP must NOT be classified as animated.
        let mut still_webp = Vec::new();
        DynamicImage::ImageRgba8(f1.clone())
            .write_to(&mut Cursor::new(&mut still_webp), image::ImageFormat::WebP)
            .expect("encode still webp");
        assert!(!is_animated_image_bytes("webp", &still_webp));

        // 3. Build a 2-frame animated GIF and verify probe + decode.
        let mut gif_bytes = Vec::new();
        {
            use image::codecs::gif::GifEncoder;
            use image::{Delay, Frame};
            let mut enc = GifEncoder::new(&mut gif_bytes);
            enc.encode_frame(Frame::from_parts(f1, 0, 0, Delay::from_numer_denom_ms(90, 1)))
                .expect("gif frame 1");
            enc.encode_frame(Frame::from_parts(f2, 0, 0, Delay::from_numer_denom_ms(150, 1)))
                .expect("gif frame 2");
        }
        assert!(is_animated_image_bytes("gif", &gif_bytes));
        let (gif_frames, gif_durs, gw, gh) =
            decode_animated_bytes("gif", &gif_bytes).expect("decode animated gif");
        assert_eq!((gw, gh), (48, 48));
        assert_eq!(gif_frames.len(), 2);
        assert!(gif_durs[0] >= 80 && gif_durs[0] <= 100);
        assert!(gif_durs[1] >= 140 && gif_durs[1] <= 160);
    }

    #[test]
    fn union_bbox_spans_all_frames_without_jitter() {
        let mut m1 = vec![0u8; 100 * 100];
        let mut m2 = vec![0u8; 100 * 100];
        for y in 20..40 {
            for x in 10..30 {
                m1[y * 100 + x] = 255;
            }
        }
        for y in 30..60 {
            for x in 25..50 {
                m2[y * 100 + x] = 255;
            }
        }
        let (x, y, w, h) = compute_union_bbox(&[m1, m2], 100, 100);
        assert_eq!(x, 8);
        assert_eq!(y, 18);
        assert_eq!(w, 44);
        assert_eq!(h, 44);
    }

    #[test]
    fn encodes_valid_animated_transparent_webp() {
        let mut f1 = RgbaImage::new(64, 64);
        let mut f2 = RgbaImage::new(64, 64);
        for y in 16..48 {
            for x in 16..48 {
                f1.put_pixel(x, y, Rgba([240, 80, 60, 255]));
            }
        }
        for y in 20..52 {
            for x in 20..52 {
                f2.put_pixel(x, y, Rgba([80, 180, 240, 200]));
            }
        }
        let bytes = encode_animated_webp(&[f1, f2], 15.0, 85.0, false, true)
            .expect("animated webp encoding must succeed");
        assert!(bytes.len() > 64);
        assert_eq!(&bytes[0..4], b"RIFF");
        assert_eq!(&bytes[8..12], b"WEBP");
        assert!(
            bytes.windows(4).any(|w| w == b"ANIM"),
            "animated WebP must contain ANIM chunk"
        );
        assert!(
            bytes.windows(4).any(|w| w == b"ANMF"),
            "animated WebP must contain ANMF frame chunks"
        );
    }

    #[test]
    fn sam2_tracks_moving_subject_and_ignores_distractor_when_weights_present() {
        let dir = PathBuf::from(
            "/home/antigravity/.gemini/jetski/brain/v1/default/jetski_remote_agents_3p_devbox/01434f9b-1982-4f4d-9c69-df495ab3c33e/scratch/sam21",
        );
        if !crate::models_dl::video_tracker_installed_in(&dir) {
            // Skip gracefully on CI where scratch weights aren't present.
            return;
        }
        // Build 3 synthetic 256x256 frames with TWO distinct shapes:
        // - Target (warm circle) moving right from x=70 -> 88 -> 106
        // - Distractor (blue square) sitting at x=190, y=128
        let make_frame = |cx: i32| -> RgbImage {
            let mut img = RgbImage::new(256, 256);
            for y in 0..256i32 {
                for x in 0..256i32 {
                    let bg = image::Rgb([30, 35, 45]);
                    let dx = x - cx;
                    let dy = y - 128;
                    let px = if dx * dx + dy * dy <= 34 * 34 {
                        image::Rgb([245, 190, 140])
                    } else if (165..225).contains(&x) && (95..165).contains(&y) {
                        image::Rgb([80, 120, 230])
                    } else {
                        bg
                    };
                    img.put_pixel(x as u32, y as u32, px);
                }
            }
            img
        };

        let frames = vec![make_frame(70), make_frame(88), make_frame(106)];
        let points = vec![VideoPromptPoint {
            x: 70.0 / 256.0,
            y: 128.0 / 256.0,
            label: 1,
        }];

        let (masks, _backend) =
            track_rgb_frames_with_bundle(&dir, &frames, 0, &points, |_, _, _| {})
                .expect("SAM 2.1 tracking must succeed");

        assert_eq!(masks.len(), 3);
        // On every frame, target center must be foreground (>200) and distractor center (195,128) must stay excluded (<40)!
        for (idx, cx) in [70usize, 88, 106].into_iter().enumerate() {
            let target_alpha = masks[idx][128 * 256 + cx];
            let distractor_alpha = masks[idx][128 * 256 + 195];
            let bg_alpha = masks[idx][10 * 256 + 10];
            assert!(
                target_alpha > 200,
                "frame {idx}: expected target alpha > 200 at ({cx},128), got {target_alpha}"
            );
            assert!(
                distractor_alpha < 40,
                "frame {idx}: distractor at (195,128) leaked into mask with alpha {distractor_alpha}"
            );
            assert!(bg_alpha < 20, "frame {idx}: background leaked with alpha {bg_alpha}");
        }

        // Also encode the tracked frames into an animated transparent WebP!
        let (cx, cy, cw, ch) = compute_union_bbox(&masks, 256, 256);
        let rgba_frames: Vec<RgbaImage> = frames
            .iter()
            .zip(masks.iter())
            .map(|(rgb, mask)| {
                let mut out = RgbaImage::new(cw, ch);
                for y in 0..ch {
                    for x in 0..cw {
                        let a = mask[((cy + y) * 256 + (cx + x)) as usize];
                        let p = rgb.get_pixel(cx + x, cy + y);
                        out.put_pixel(x, y, Rgba([p[0], p[1], p[2], a]));
                    }
                }
                out
            })
            .collect();
        let webp = encode_animated_webp(&rgba_frames, 12.0, 85.0, false, true)
            .expect("tracked webp encode must succeed");
        assert_eq!(&webp[0..4], b"RIFF");
        assert_eq!(&webp[8..12], b"WEBP");
        assert!(webp.windows(4).any(|w| w == b"ANIM"));
    }
}
