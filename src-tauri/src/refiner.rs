//! Guided cutout refinement ("Refine Cutout"): lets the user highlight missed
//! foreground areas (Keep) or leftover background areas (Drop) and click
//! "Re-evaluate" to recover clean edges.
//!
//! Crops a generous context window around the highlights, re-runs whichever
//! cutout model is currently active (BiRefNet Full/Lite, IS-Net, U²-Net, or
//! any custom `.onnx`) at full local resolution, combines the zoomed AI mask
//! with local RGB color affinity from the highlight seeds, and snaps edges
//! to the original image with a fast O(N) Guided Filter.

use image::imageops::{self, FilterType};
use image::{DynamicImage, GrayImage, RgbImage, RgbaImage};
use serde::Deserialize;

use crate::inference::{self, ModelSpec};
use crate::{image_ops, AppError};

/// One highlight stroke painted on the Original image, in image pixel coordinates.
#[derive(Debug, Clone, Deserialize)]
pub struct RefineStroke {
    pub radius: f32,
    /// `true` = Keep (include missed foreground), `false` = Drop (remove background).
    pub keep: bool,
    pub points: Vec<[f32; 2]>,
}

/// Stamps a filled circle into a single-channel `0..255` mask buffer.
fn stamp_circle(mask: &mut [u8], w: u32, h: u32, cx: f32, cy: f32, r: f32, val: u8) {
    let x0 = ((cx - r).floor() as i64).max(0);
    let x1 = ((cx + r).ceil() as i64).min(w as i64 - 1);
    let y0 = ((cy - r).floor() as i64).max(0);
    let y1 = ((cy + r).ceil() as i64).min(h as i64 - 1);
    let r2 = r * r;
    let wu = w as usize;
    for y in y0..=y1 {
        let dy = y as f32 + 0.5 - cy;
        let row = y as usize * wu;
        for x in x0..=x1 {
            let dx = x as f32 + 0.5 - cx;
            if dx * dx + dy * dy <= r2 {
                mask[row + x as usize] = val;
            }
        }
    }
}

const LABEL_NONE: u8 = 0;
const LABEL_KEEP: u8 = 1;
const LABEL_DROP: u8 = 2;

/// Rasterizes all strokes chronologically into a single label buffer so the
/// most recent Keep or Drop stroke overwrites any earlier opposing stroke on
/// overlapping pixels. Returns mutually exclusive `(keep_mask, drop_mask)` buffers.
fn rasterize_stroke_masks(
    w: u32,
    h: u32,
    strokes: &[RefineStroke],
    radius_scale: f32,
    extra_pad: f32,
) -> (Vec<u8>, Vec<u8>) {
    let n = (w as usize) * (h as usize);
    let mut labels = vec![LABEL_NONE; n];
    for stroke in strokes {
        let val = if stroke.keep { LABEL_KEEP } else { LABEL_DROP };
        let r = (stroke.radius.max(2.0) * radius_scale + extra_pad).max(1.5);
        let step = (r * 0.35).max(1.0);
        let mut last: Option<[f32; 2]> = None;
        for &p in &stroke.points {
            match last {
                None => stamp_circle(&mut labels, w, h, p[0], p[1], r, val),
                Some(q) => {
                    let dx = p[0] - q[0];
                    let dy = p[1] - q[1];
                    let dist = (dx * dx + dy * dy).sqrt();
                    let n_steps = (dist / step).ceil().max(1.0) as u32;
                    for i in 1..=n_steps {
                        let t = i as f32 / n_steps as f32;
                        stamp_circle(&mut labels, w, h, q[0] + dx * t, q[1] + dy * t, r, val);
                    }
                }
            }
            last = Some(p);
        }
    }
    let mut keep_mask = vec![0u8; n];
    let mut drop_mask = vec![0u8; n];
    for i in 0..n {
        if labels[i] == LABEL_KEEP {
            keep_mask[i] = 255;
        } else if labels[i] == LABEL_DROP {
            drop_mask[i] = 255;
        }
    }
    (keep_mask, drop_mask)
}

/// Ensures resolved core pixels always keep their halo ownership over any
/// expanded halo from an opposing stroke.
fn enforce_core_over_halo(
    keep_core: &[u8],
    drop_core: &[u8],
    keep_halo: &mut [u8],
    drop_halo: &mut [u8],
) {
    for i in 0..keep_core.len() {
        if keep_core[i] > 0 {
            keep_halo[i] = 255;
            drop_halo[i] = 0;
        } else if drop_core[i] > 0 {
            drop_halo[i] = 255;
            keep_halo[i] = 0;
        }
    }
}

/// Bounding box `(left, top, right, bottom)` (inclusive) of every stroke in `strokes`.
fn strokes_bounds(w: u32, h: u32, strokes: &[RefineStroke]) -> Option<(u32, u32, u32, u32)> {
    let mut min_x = f32::INFINITY;
    let mut min_y = f32::INFINITY;
    let mut max_x = f32::NEG_INFINITY;
    let mut max_y = f32::NEG_INFINITY;
    let mut any = false;

    for s in strokes {
        let r = s.radius.max(2.0);
        for &p in &s.points {
            any = true;
            min_x = min_x.min(p[0] - r);
            min_y = min_y.min(p[1] - r);
            max_x = max_x.max(p[0] + r);
            max_y = max_y.max(p[1] + r);
        }
    }
    if !any {
        return None;
    }
    let l = (min_x.floor() as i64).clamp(0, w as i64 - 1) as u32;
    let t = (min_y.floor() as i64).clamp(0, h as i64 - 1) as u32;
    let r = (max_x.ceil() as i64).clamp(l as i64, w as i64 - 1) as u32;
    let b = (max_y.ceil() as i64).clamp(t as i64, h as i64 - 1) as u32;
    Some((l, t, r, b))
}

/// Plans a generous context-padded crop `(x, y, cw, ch)` around the highlighted
/// region so the model sees both the missed detail and its surrounding subject
/// and background at high local resolution.
pub fn plan_refine_crop(
    width: u32,
    height: u32,
    bounds: (u32, u32, u32, u32),
) -> (u32, u32, u32, u32) {
    let bw = bounds.2 - bounds.0 + 1;
    let bh = bounds.3 - bounds.1 + 1;
    let base_side = ((bw.max(bh) as f32) * 2.4).max(384.0).round() as u32;
    let cw = base_side.min(width);
    let ch = base_side.min(height);
    let cx = bounds.0 + bw / 2;
    let cy = bounds.1 + bh / 2;
    let x = cx.saturating_sub(cw / 2).min(width.saturating_sub(cw));
    let y = cy.saturating_sub(ch / 2).min(height.saturating_sub(ch));
    (x, y, cw, ch)
}

/// O(N) separable box mean filter on an `f32` plane of size `w x h`.
fn box_mean(src: &[f32], w: usize, h: usize, radius: usize) -> Vec<f32> {
    if radius == 0 || w == 0 || h == 0 {
        return src.to_vec();
    }
    let mut tmp = vec![0.0f32; w * h];
    let mut dst = vec![0.0f32; w * h];

    // Horizontal pass with running sum
    for y in 0..h {
        let row = y * w;
        let mut sum = 0.0f32;
        let mut count = 0usize;
        let r_end = radius.min(w - 1);
        for x in 0..=r_end {
            sum += src[row + x];
            count += 1;
        }
        for x in 0..w {
            tmp[row + x] = sum / count as f32;
            let add_x = x + radius + 1;
            if add_x < w {
                sum += src[row + add_x];
                count += 1;
            }
            if x >= radius {
                sum -= src[row + x - radius];
                count -= 1;
            }
        }
    }

    // Vertical pass with running sum
    for x in 0..w {
        let mut sum = 0.0f32;
        let mut count = 0usize;
        let r_end = radius.min(h - 1);
        for y in 0..=r_end {
            sum += tmp[y * w + x];
            count += 1;
        }
        for y in 0..h {
            dst[y * w + x] = sum / count as f32;
            let add_y = y + radius + 1;
            if add_y < h {
                sum += tmp[add_y * w + x];
                count += 1;
            }
            if y >= radius {
                sum -= tmp[(y - radius) * w + x];
                count -= 1;
            }
        }
    }

    dst
}

/// Fast O(N) edge-preserving Guided Filter (He et al. 2010) using grayscale
/// guidance `guide` (0..1) to snap soft mask `p` (0..1) to real image edges.
pub fn guided_filter(guide: &[f32], p: &[f32], w: usize, h: usize, radius: usize, eps: f32) -> Vec<f32> {
    let n = w * h;
    let mean_i = box_mean(guide, w, h, radius);
    let mean_p = box_mean(p, w, h, radius);

    let mut ii = vec![0.0f32; n];
    let mut ip = vec![0.0f32; n];
    for k in 0..n {
        ii[k] = guide[k] * guide[k];
        ip[k] = guide[k] * p[k];
    }
    let corr_i = box_mean(&ii, w, h, radius);
    let corr_ip = box_mean(&ip, w, h, radius);

    let mut a = vec![0.0f32; n];
    let mut b = vec![0.0f32; n];
    for k in 0..n {
        let var_i = (corr_i[k] - mean_i[k] * mean_i[k]).max(0.0);
        let cov_ip = corr_ip[k] - mean_i[k] * mean_p[k];
        let ak = cov_ip / (var_i + eps);
        a[k] = ak;
        b[k] = mean_p[k] - ak * mean_i[k];
    }

    let mean_a = box_mean(&a, w, h, radius);
    let mean_b = box_mean(&b, w, h, radius);

    let mut out = vec![0.0f32; n];
    for k in 0..n {
        out[k] = (mean_a[k] * guide[k] + mean_b[k]).clamp(0.0, 1.0);
    }
    out
}

/// Computes mean RGB color of pixels selected by `selector`, returning `None` if empty.
fn mean_color<F>(rgb: &RgbImage, selector: F) -> Option<[f32; 3]>
where
    F: Fn(usize) -> bool,
{
    let mut sum = [0.0f64; 3];
    let mut count = 0u64;
    for (idx, px) in rgb.pixels().enumerate() {
        if selector(idx) {
            sum[0] += px[0] as f64;
            sum[1] += px[1] as f64;
            sum[2] += px[2] as f64;
            count += 1;
        }
    }
    if count == 0 {
        None
    } else {
        let inv = 1.0 / (count as f64 * 255.0);
        Some([
            (sum[0] * inv) as f32,
            (sum[1] * inv) as f32,
            (sum[2] * inv) as f32,
        ])
    }
}

fn rgb_dist_sq(px: &image::Rgb<u8>, target: [f32; 3]) -> f32 {
    let dr = px[0] as f32 / 255.0 - target[0];
    let dg = px[1] as f32 / 255.0 - target[1];
    let db = px[2] as f32 / 255.0 - target[2];
    dr * dr + dg * dg + db * db
}

/// Smoothly merges a crop's refined `0..1` alpha matte back into `cutout` ONLY
/// inside the feathered influence zone around the user's strokes. Untouched
/// pixels outside the highlight influence zone stay bit-for-bit identical.
pub fn merge_refined_crop(
    cutout: &mut RgbaImage,
    crop_rect: (u32, u32, u32, u32),
    refined_alpha: &[f32],
    keep_influence: &[f32],
    drop_influence: &[f32],
) {
    let (cx, cy, cw, ch) = crop_rect;
    let cwu = cw as usize;
    for y in 0..ch {
        let row = y as usize * cwu;
        for x in 0..cw {
            let idx = row + x as usize;
            let kw = keep_influence[idx].clamp(0.0, 1.0);
            let dw = drop_influence[idx].clamp(0.0, 1.0);
            if kw <= 0.001 && dw <= 0.001 {
                continue;
            }
            let px = cutout.get_pixel_mut(cx + x, cy + y);
            let old_a = px[3] as f32 / 255.0;
            let new_a = refined_alpha[idx].clamp(0.0, 1.0);

            let mut target = old_a;
            if kw > 0.001 {
                // Keep highlights recover missed foreground without erasing existing FG.
                let raised = old_a.max(new_a);
                target = old_a + (raised - old_a) * kw;
            }
            if dw > 0.001 {
                // Drop highlights remove leftover background without adding new FG.
                let lowered = target.min(new_a);
                target = target + (lowered - target) * dw;
            }
            px[3] = (target * 255.0).round().clamp(0.0, 255.0) as u8;
        }
    }
}

/// Builds a smooth `0..1` influence weight field over a crop from a binary stroke mask.
fn build_influence_field(mask: &[u8], w: usize, h: usize, feather_radius: usize) -> Vec<f32> {
    let raw: Vec<f32> = mask.iter().map(|&v| if v > 0 { 1.0 } else { 0.0 }).collect();
    let blurred = box_mean(&raw, w, h, feather_radius);
    let blurred2 = box_mean(&blurred, w, h, feather_radius.max(1));
    // Boost core slightly so painted interior gets full weight=1.0 while rim feathers smoothly.
    blurred2
        .into_iter()
        .zip(raw)
        .map(|(b, r)| (r.max((b * 2.2).min(1.0))).clamp(0.0, 1.0))
        .collect()
}

/// Samples up to `max_points` spatially well-distributed prompt points from a binary mask
/// in normalized `[0, 1]` crop coordinates for SAM 2.1.
fn sample_prompt_points_from_mask(
    mask: &[u8],
    w: u32,
    h: u32,
    max_points: usize,
    label: i32,
) -> Vec<crate::video::VideoPromptPoint> {
    if max_points == 0 || w == 0 || h == 0 {
        return Vec::new();
    }
    let wu = w as usize;
    let hu = h as usize;
    let mut min_x = wu;
    let mut min_y = hu;
    let mut max_x = 0usize;
    let mut max_y = 0usize;
    let mut count = 0usize;
    for y in 0..hu {
        let row = y * wu;
        for x in 0..wu {
            if mask[row + x] > 0 {
                count += 1;
                if x < min_x {
                    min_x = x;
                }
                if y < min_y {
                    min_y = y;
                }
                if x > max_x {
                    max_x = x;
                }
                if y > max_y {
                    max_y = y;
                }
            }
        }
    }
    if count == 0 {
        return Vec::new();
    }

    let bw = (max_x - min_x + 1) as f32;
    let bh = (max_y - min_y + 1) as f32;
    let aspect = (bw / bh.max(1.0)).clamp(0.25, 4.0);
    let cols = ((max_points as f32 * aspect).sqrt().round() as usize).clamp(1, max_points);
    let rows = ((max_points + cols - 1) / cols).max(1);

    let mut pts = Vec::with_capacity(max_points);
    for r in 0..rows {
        let y0 = min_y + (r * (max_y - min_y + 1)) / rows;
        let y1 = (min_y + ((r + 1) * (max_y - min_y + 1)) / rows).min(hu);
        for c in 0..cols {
            if pts.len() >= max_points {
                break;
            }
            let x0 = min_x + (c * (max_x - min_x + 1)) / cols;
            let x1 = (min_x + ((c + 1) * (max_x - min_x + 1)) / cols).min(wu);
            if x0 >= x1 || y0 >= y1 {
                continue;
            }
            let mut sx = 0.0f64;
            let mut sy = 0.0f64;
            let mut n = 0usize;
            for y in y0..y1 {
                let row = y * wu;
                for x in x0..x1 {
                    if mask[row + x] > 0 {
                        sx += x as f64;
                        sy += y as f64;
                        n += 1;
                    }
                }
            }
            if n == 0 {
                continue;
            }
            let cx = sx / n as f64;
            let cy = sy / n as f64;
            // Snap to the active pixel in this cell closest to the cell centroid.
            let mut best = (x0, y0);
            let mut best_d2 = f64::INFINITY;
            for y in y0..y1 {
                let row = y * wu;
                for x in x0..x1 {
                    if mask[row + x] > 0 {
                        let dx = x as f64 - cx;
                        let dy = y as f64 - cy;
                        let d2 = dx * dx + dy * dy;
                        if d2 < best_d2 {
                            best_d2 = d2;
                            best = (x, y);
                        }
                    }
                }
            }
            pts.push(crate::video::VideoPromptPoint {
                x: ((best.0 as f32 + 0.5) / w as f32).clamp(0.0, 1.0),
                y: ((best.1 as f32 + 0.5) / h as f32).clamp(0.0, 1.0),
                label,
            });
        }
    }
    pts
}

/// Prompt-aware local refinement using SAM 2.1 Tiny (Option 2): turns Keep and Drop
/// strokes + surrounding cutout anchors into explicit positive/negative prompts so
/// the model obeys what to remove or add back, with strict zero alpha inside Drop
/// strokes so erased outlines leave no faint ghost.
pub fn refine_local_with_sam2_dir(
    tracker_dir: &std::path::Path,
    original: &DynamicImage,
    cutout: &mut RgbaImage,
    strokes: &[RefineStroke],
) -> Result<&'static str, AppError> {
    let (width, height) = cutout.dimensions();
    let bounds = strokes_bounds(width, height, strokes).ok_or_else(|| {
        AppError::Io("Highlight an area on Original or Result before re-evaluating.".into())
    })?;
    let (cx, cy, cw, ch) = plan_refine_crop(width, height, bounds);
    let (cwu, chu) = (cw as usize, ch as usize);
    let n = cwu * chu;

    let local_strokes: Vec<RefineStroke> = strokes
        .iter()
        .map(|s| RefineStroke {
            radius: s.radius,
            keep: s.keep,
            points: s
                .points
                .iter()
                .map(|p| [p[0] - cx as f32, p[1] - cy as f32])
                .collect(),
        })
        .collect();

    let max_radius = local_strokes
        .iter()
        .map(|s| s.radius)
        .fold(8.0f32, f32::max);
    let halo_pad = (max_radius * 0.7).clamp(8.0, 36.0);

    let (keep_mask, drop_mask) = rasterize_stroke_masks(cw, ch, &local_strokes, 1.0, 0.0);
    let (mut keep_halo, mut drop_halo) =
        rasterize_stroke_masks(cw, ch, &local_strokes, 1.45, halo_pad);
    enforce_core_over_halo(&keep_mask, &drop_mask, &mut keep_halo, &mut drop_halo);

    let mut existing = vec![0.0f32; n];
    for y in 0..ch {
        let row = y as usize * cwu;
        for x in 0..cw {
            existing[row + x as usize] = cutout.get_pixel(cx + x, cy + y)[3] as f32 / 255.0;
        }
    }

    let has_keep = keep_mask.iter().any(|&v| v > 0);
    let has_drop = drop_mask.iter().any(|&v| v > 0);

    let mut keep_pts = Vec::new();
    let mut drop_pts = Vec::new();
    if has_keep {
        keep_pts.extend(sample_prompt_points_from_mask(&keep_mask, cw, ch, 12, 1));
        if has_drop {
            keep_pts.extend(sample_prompt_points_from_mask(&drop_mask, cw, ch, 8, 0));
        }
    }
    if has_drop {
        // Segment the unwanted/dropped object or outline directly as positive (`label=1`)
        // so SAM 2.1 cleanly isolates it without conflicting anchors on its own corners.
        drop_pts.extend(sample_prompt_points_from_mask(&drop_mask, cw, ch, 12, 1));
        if has_keep {
            drop_pts.extend(sample_prompt_points_from_mask(&keep_mask, cw, ch, 8, 0));
        }
    }

    let orig_rgb = original.to_rgb8();
    let crop_rgb = imageops::crop_imm(&orig_rgb, cx, cy, cw, ch).to_image();

    let mut prompt_sets: Vec<&[crate::video::VideoPromptPoint]> = Vec::new();
    let keep_idx = if !keep_pts.is_empty() {
        let idx = prompt_sets.len();
        prompt_sets.push(&keep_pts);
        Some(idx)
    } else {
        None
    };
    let drop_idx = if !drop_pts.is_empty() {
        let idx = prompt_sets.len();
        prompt_sets.push(&drop_pts);
        Some(idx)
    } else {
        None
    };

    let (sam_masks, _backend) =
        crate::video::sam2_segment_crop_with_dir(tracker_dir, &crop_rgb, &prompt_sets)?;

    let mut refined = existing.clone();

    // Apply Keep mask cleanly inside keep_halo.
    if let Some(ki) = keep_idx {
        let keep_sam = &sam_masks[ki];
        for i in 0..n {
            if keep_halo[i] > 0 {
                let mut v = keep_sam[i];
                if keep_mask[i] > 0 && v > 0.35 {
                    v = v.max(0.95);
                }
                refined[i] = refined[i].max(v);
            }
        }
    }

    // Apply inverted Drop mask cleanly inside drop_halo, guarding against SAM latching
    // onto the entire main subject when trimming a tiny bump off its edge.
    if let Some(di) = drop_idx {
        let drop_sam = &sam_masks[di];
        let mut outside_fg_total = 0usize;
        let mut outside_fg_dropped = 0usize;
        for i in 0..n {
            if existing[i] > 0.90 && drop_halo[i] == 0 {
                outside_fg_total += 1;
                if drop_sam[i] > 0.5 {
                    outside_fg_dropped += 1;
                }
            }
        }
        let latched_main_subject = outside_fg_total >= 64
            && (outside_fg_dropped as f32 / outside_fg_total as f32) > 0.65;

        for i in 0..n {
            if drop_mask[i] > 0 {
                // Hard zero inside every pixel directly painted Drop: zero faint outline.
                refined[i] = 0.0;
            } else if drop_halo[i] > 0 && !latched_main_subject {
                let keep_prob = (1.0 - drop_sam[i]).clamp(0.0, 1.0);
                let snapped = if keep_prob < 0.14 { 0.0 } else { keep_prob };
                refined[i] = refined[i].min(snapped);
            }
        }
    }

    let feather_r = ((max_radius * 0.35).round() as usize).clamp(3, 18);
    let keep_inf = build_influence_field(&keep_halo, cwu, chu, feather_r);
    let drop_inf = build_influence_field(&drop_halo, cwu, chu, feather_r);

    merge_refined_crop(cutout, (cx, cy, cw, ch), &refined, &keep_inf, &drop_inf);
    Ok("SAM 2.1")
}

/// Local cutout refinement: prefers prompt-aware SAM 2.1 Tiny when installed, and
/// falls back to the active background-removal model + hard-zero Drop enforcement
/// when SAM 2.1 hasn't been downloaded yet.
pub fn refine_local(
    spec: &ModelSpec,
    original: &DynamicImage,
    cutout: &mut RgbaImage,
    strokes: &[RefineStroke],
) -> Result<&'static str, AppError> {
    if let Ok(tracker_dir) = crate::video::resolve_tracker_dir() {
        match refine_local_with_sam2_dir(&tracker_dir, original, cutout, strokes) {
            Ok(engine) => return Ok(engine),
            Err(err) => {
                crate::memstat::log_line(&format!(
                    "[refine] SAM 2.1 refinement failed ({err}); falling back to active model"
                ));
            }
        }
    }

    let (width, height) = cutout.dimensions();
    let bounds = strokes_bounds(width, height, strokes).ok_or_else(|| {
        AppError::Io("Highlight an area on Original or Result before re-evaluating.".into())
    })?;
    let (cx, cy, cw, ch) = plan_refine_crop(width, height, bounds);
    let (cwu, chu) = (cw as usize, ch as usize);

    // 1. Shift strokes into crop-local coordinates.
    let local_strokes: Vec<RefineStroke> = strokes
        .iter()
        .map(|s| RefineStroke {
            radius: s.radius,
            keep: s.keep,
            points: s
                .points
                .iter()
                .map(|p| [p[0] - cx as f32, p[1] - cy as f32])
                .collect(),
        })
        .collect();

    let max_radius = local_strokes
        .iter()
        .map(|s| s.radius)
        .fold(8.0f32, f32::max);
    let halo_pad = (max_radius * 0.7).clamp(8.0, 36.0);

    let (keep_mask, drop_mask) = rasterize_stroke_masks(cw, ch, &local_strokes, 1.0, 0.0);
    let (mut keep_halo, mut drop_halo) =
        rasterize_stroke_masks(cw, ch, &local_strokes, 1.45, halo_pad);
    enforce_core_over_halo(&keep_mask, &drop_mask, &mut keep_halo, &mut drop_halo);

    let orig_rgb = original.to_rgb8();
    let crop_rgb = imageops::crop_imm(&orig_rgb, cx, cy, cw, ch).to_image();

    // 2. Run the active background-removal model at full local resolution on the crop.
    let input_size = inference::effective_input_size(spec);
    let resized = imageops::resize(&crop_rgb, input_size, input_size, FilterType::Triangle);
    let raw_mask = if input_size == spec.input_size {
        inference::run_inference(spec, &resized)?
    } else {
        let mut reduced = spec.clone();
        reduced.input_size = input_size;
        match inference::run_inference(&reduced, &resized) {
            Ok(mask) => mask,
            Err(_) => {
                inference::mark_native_only(&spec.path);
                let full_resized = imageops::resize(
                    &crop_rgb,
                    spec.input_size,
                    spec.input_size,
                    FilterType::Triangle,
                );
                inference::run_inference(spec, &full_resized)?
            }
        }
    };
    let mask_dim = if raw_mask.len() == (input_size * input_size) as usize {
        input_size
    } else {
        spec.input_size
    };
    let local_ai = image_ops::resize_mask_to(&raw_mask, mask_dim, cw, ch);

    // 3. Extract existing alpha inside crop + compute local FG/BG color affinity.
    let n = cwu * chu;
    let mut existing = vec![0.0f32; n];
    for y in 0..ch {
        let row = y as usize * cwu;
        for x in 0..cw {
            existing[row + x as usize] = cutout.get_pixel(cx + x, cy + y)[3] as f32 / 255.0;
        }
    }

    let keep_fg_color = mean_color(&crop_rgb, |i| keep_mask[i] > 0)
        .or_else(|| mean_color(&crop_rgb, |i| existing[i] > 0.85));
    let bg_color = mean_color(&crop_rgb, |i| drop_mask[i] > 0)
        .or_else(|| mean_color(&crop_rgb, |i| existing[i] < 0.08 && keep_halo[i] == 0));

    // Combine zoomed AI prediction with user-guided color affinity.
    let mut guide_luma = vec![0.0f32; n];
    let mut combined = vec![0.0f32; n];
    for (i, px) in crop_rgb.pixels().enumerate() {
        guide_luma[i] =
            (0.299 * px[0] as f32 + 0.587 * px[1] as f32 + 0.114 * px[2] as f32) / 255.0;

        let mut prob = local_ai[i];

        // Color-affinity boost when user highlighted Keep (helps recover low-contrast
        // limbs even if the RGB-only saliency model gave only partial confidence).
        if keep_halo[i] > 0 {
            let color_prob = match (keep_fg_color, bg_color) {
                (Some(fg), Some(bg)) => {
                    let df = rgb_dist_sq(px, fg);
                    let db = rgb_dist_sq(px, bg);
                    (db / (df + db + 1e-4)).clamp(0.0, 1.0)
                }
                _ => 0.72,
            };
            if keep_mask[i] > 0 {
                let seed_boost = (0.55 + 0.45 * color_prob).clamp(0.0, 1.0);
                prob = prob.max(seed_boost);
            } else {
                prob = prob.max((prob * 0.65 + color_prob * 0.45).clamp(0.0, 1.0));
            }
        }

        // Drop highlight suppression: force painted Drop core directly to 0.0 so
        // erased outlines never retain partial alpha, and suppress the surrounding halo.
        if drop_mask[i] > 0 {
            prob = 0.0;
        } else if drop_halo[i] > 0 {
            let bg_prob = match (keep_fg_color, bg_color) {
                (Some(fg), Some(bg)) => {
                    let df = rgb_dist_sq(px, fg);
                    let db = rgb_dist_sq(px, bg);
                    (df / (df + db + 1e-4)).clamp(0.0, 1.0)
                }
                _ => 0.75,
            };
            prob = prob.min((1.0 - bg_prob * 0.75).clamp(0.0, 1.0));
        }

        combined[i] = prob;
    }

    // 4. Edge-preserving Guided Filter snaps the refined mask tightly to RGB edges.
    let gf_radius = ((cw.max(ch) as f32 * 0.012).round() as usize).clamp(4, 16);
    let snapped = guided_filter(&guide_luma, &combined, cwu, chu, gf_radius, 0.0025);

    // Apply clean smoothstep contrast shaping and re-enforce hard zero inside Drop core
    // so Guided Filter cannot bleed a faint luminance outline back into erased pixels.
    let mut shaped: Vec<f32> = snapped
        .into_iter()
        .map(|v| {
            let low = 0.12f32;
            let high = 0.90f32;
            if v <= low {
                0.0
            } else if v >= high {
                1.0
            } else {
                let t = (v - low) / (high - low);
                t * t * (3.0 - 2.0 * t)
            }
        })
        .collect();
    for i in 0..n {
        if drop_mask[i] > 0 {
            shaped[i] = 0.0;
        }
    }

    let feather_r = ((max_radius * 0.40).round() as usize).clamp(4, 20);
    let keep_inf = build_influence_field(&keep_halo, cwu, chu, feather_r);
    let drop_inf = build_influence_field(&drop_halo, cwu, chu, feather_r);

    merge_refined_crop(cutout, (cx, cy, cw, ch), &shaped, &keep_inf, &drop_inf);
    Ok("Active model")
}

/// Copies RGB pixels from `erased_rgb` into `cutout` while keeping `cutout`'s
/// exact existing alpha channel (including any Refine Cutout edits) intact.
pub fn apply_rgb_preserving_alpha(erased_rgb: &RgbImage, cutout: &mut RgbaImage) {
    let (w, h) = cutout.dimensions();
    let (ew, eh) = erased_rgb.dimensions();
    let mw = w.min(ew);
    let mh = h.min(eh);
    for y in 0..mh {
        for x in 0..mw {
            let src = erased_rgb.get_pixel(x, y);
            let dst = cutout.get_pixel_mut(x, y);
            dst[0] = src[0];
            dst[1] = src[1];
            dst[2] = src[2];
        }
    }
}

/// Returns true when the painted erase stroke overlaps BOTH foreground
/// (`alpha > 20`) and transparent background (`alpha < 235`), meaning the user
/// erased across the cutout silhouette boundary and the local crop should be
/// re-cut rather than strictly preserving the old silhouette.
pub fn stroke_crosses_cutout_boundary(erase_mask: &GrayImage, cutout: &RgbaImage) -> bool {
    let (w, h) = cutout.dimensions();
    let (mw, mh) = erase_mask.dimensions();
    let cw = w.min(mw);
    let ch = h.min(mh);
    let mut saw_fg = false;
    let mut saw_bg = false;
    for y in 0..ch {
        for x in 0..cw {
            if erase_mask.get_pixel(x, y)[0] > 0 {
                let a = cutout.get_pixel(x, y)[3];
                if a > 20 {
                    saw_fg = true;
                }
                if a < 235 {
                    saw_bg = true;
                }
                if saw_fg && saw_bg {
                    return true;
                }
            }
        }
    }
    false
}

/// Re-runs the active background-removal model only on a context-padded local
/// crop around `erase_mask` on `erased_rgb`, and smoothly blends the updated
/// alpha into `cutout` ONLY inside the feathered erase neighborhood so Refine
/// Cutout edits everywhere else stay untouched.
pub fn recut_erased_crop(
    spec: &ModelSpec,
    erased_rgb: &RgbImage,
    cutout: &mut RgbaImage,
    erase_mask: &GrayImage,
) -> Result<(), AppError> {
    let (w, h) = cutout.dimensions();
    let (mw, mh) = erase_mask.dimensions();
    let cw_all = w.min(mw);
    let ch_all = h.min(mh);

    let mut bounds: Option<(u32, u32, u32, u32)> = None;
    for y in 0..ch_all {
        for x in 0..cw_all {
            if erase_mask.get_pixel(x, y)[0] > 0 {
                bounds = Some(match bounds {
                    None => (x, y, x, y),
                    Some((l, t, r, b)) => (l.min(x), t.min(y), r.max(x), b.max(y)),
                });
            }
        }
    }
    let Some(bounds) = bounds else {
        return Ok(());
    };

    let (cx, cy, cw, ch) = plan_refine_crop(w, h, bounds);
    let (cwu, chu) = (cw as usize, ch as usize);
    let crop_rgb = imageops::crop_imm(erased_rgb, cx, cy, cw, ch).to_image();

    let input_size = inference::effective_input_size(spec);
    let resized = imageops::resize(&crop_rgb, input_size, input_size, FilterType::Triangle);
    let raw_mask = if input_size == spec.input_size {
        inference::run_inference(spec, &resized)?
    } else {
        let mut reduced = spec.clone();
        reduced.input_size = input_size;
        match inference::run_inference(&reduced, &resized) {
            Ok(mask) => mask,
            Err(_) => {
                inference::mark_native_only(&spec.path);
                let full_resized = imageops::resize(
                    &crop_rgb,
                    spec.input_size,
                    spec.input_size,
                    FilterType::Triangle,
                );
                inference::run_inference(spec, &full_resized)?
            }
        }
    };
    let mask_dim = if raw_mask.len() == (input_size * input_size) as usize {
        input_size
    } else {
        spec.input_size
    };
    let local_ai = image_ops::resize_mask_to(&raw_mask, mask_dim, cw, ch);

    // Snap edges to the newly erased RGB guide using fast O(N) Guided Filter.
    let n = cwu * chu;
    let mut guide_luma = vec![0.0f32; n];
    for (i, px) in crop_rgb.pixels().enumerate() {
        guide_luma[i] =
            (0.299 * px[0] as f32 + 0.587 * px[1] as f32 + 0.114 * px[2] as f32) / 255.0;
    }
    let gf_r = ((cw.max(ch) as f32 * 0.015).round() as usize).clamp(4, 14);
    let snapped = guided_filter(&guide_luma, &local_ai, cwu, chu, gf_r, 0.002);

    // Build feathered influence field strictly around the painted erase mask.
    let mut local_mask = vec![0u8; n];
    for y in 0..ch {
        let row = y as usize * cwu;
        for x in 0..cw {
            local_mask[row + x as usize] = erase_mask.get_pixel(cx + x, cy + y)[0];
        }
    }
    let feather = ((cw.max(ch) as f32 * 0.03).round() as usize).clamp(6, 28);
    let influence = build_influence_field(&local_mask, cwu, chu, feather);

    for y in 0..ch {
        let row = y as usize * cwu;
        for x in 0..cw {
            let idx = row + x as usize;
            let w_inf = influence[idx].clamp(0.0, 1.0);
            if w_inf <= 0.001 {
                continue;
            }
            let px = cutout.get_pixel_mut(cx + x, cy + y);
            let old_a = px[3] as f32 / 255.0;
            let new_a = snapped[idx].clamp(0.0, 1.0);
            let blended = old_a + (new_a - old_a) * w_inf;
            px[3] = (blended * 255.0).round().clamp(0.0, 255.0) as u8;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn erase_boundary_detection_and_alpha_preservation() {
        let mut cutout = RgbaImage::from_pixel(40, 40, image::Rgba([10, 20, 30, 0]));
        for y in 10..30 {
            for x in 10..30 {
                cutout.put_pixel(x, y, image::Rgba([10, 20, 30, 255]));
            }
        }

        // Stroke completely inside subject -> does NOT cross boundary
        let mut inner_mask = GrayImage::new(40, 40);
        for y in 14..20 {
            for x in 14..20 {
                inner_mask.put_pixel(x, y, image::Luma([255]));
            }
        }
        assert!(!stroke_crosses_cutout_boundary(&inner_mask, &cutout));

        // Stroke straddling edge (x=8..14) -> crosses boundary
        let mut edge_mask = GrayImage::new(40, 40);
        for y in 14..20 {
            for x in 8..14 {
                edge_mask.put_pixel(x, y, image::Luma([255]));
            }
        }
        assert!(stroke_crosses_cutout_boundary(&edge_mask, &cutout));

        // Applying erased RGB preserves exact alpha silhouette
        let erased_rgb = RgbImage::from_pixel(40, 40, image::Rgb([200, 150, 100]));
        apply_rgb_preserving_alpha(&erased_rgb, &mut cutout);
        assert_eq!(cutout.get_pixel(15, 15).0, [200, 150, 100, 255]);
        assert_eq!(cutout.get_pixel(2, 2).0, [200, 150, 100, 0]);
    }

    #[test]
    fn plan_refine_crop_stays_inside_image_bounds() {
        let (x, y, cw, ch) = plan_refine_crop(1920, 1080, (1800, 950, 1900, 1050));
        assert!(x + cw <= 1920);
        assert!(y + ch <= 1080);
        assert!(cw >= 384 && ch >= 384);
        assert!(x <= 1800 && x + cw >= 1900);
        assert!(y <= 950 && y + ch >= 1050);
    }

    #[test]
    fn guided_filter_snaps_soft_mask_to_sharp_guide_edge() {
        let (w, h) = (64usize, 64usize);
        // Synthetic sharp vertical boundary at x=32: bright arm on left (0.9), dark bg on right (0.1).
        let mut guide = vec![0.0f32; w * h];
        let mut blurry_p = vec![0.0f32; w * h];
        for y in 0..h {
            for x in 0..w {
                guide[y * w + x] = if x < 32 { 0.9 } else { 0.1 };
                // Blurry mask transitions slowly across x=24..40 (bleeding into background at x=34).
                blurry_p[y * w + x] = ((40.0 - x as f32) / 16.0).clamp(0.0, 1.0);
            }
        }
        let filtered = guided_filter(&guide, &blurry_p, w, h, 10, 0.0005);
        let inside_arm = filtered[32 * w + 30];
        let outside_bg = filtered[32 * w + 34];
        // Input blurry_p was 0.625 vs 0.375 (delta 0.25); Guided Filter snaps it sharply (>0.55 delta).
        assert!(
            inside_arm > 0.78 && outside_bg < 0.25 && (inside_arm - outside_bg) > 0.55,
            "expected sharp snap across x=32, got inside={inside_arm}, outside={outside_bg}"
        );
    }

    #[test]
    fn merge_refined_crop_preserves_rgb_and_untouched_regions() {
        let mut cutout = RgbaImage::from_pixel(40, 40, image::Rgba([120, 80, 40, 0]));
        cutout.put_pixel(2, 2, image::Rgba([10, 20, 30, 255]));
        let refined = vec![1.0f32; 20 * 20];
        let keep_inf = vec![1.0f32; 20 * 20];
        let drop_inf = vec![0.0f32; 20 * 20];

        merge_refined_crop(&mut cutout, (10, 10, 20, 20), &refined, &keep_inf, &drop_inf);
        // Untouched pixel outside crop stays unchanged
        assert_eq!(cutout.get_pixel(2, 2).0, [10, 20, 30, 255]);
        // Pixel inside Keep influence raises alpha to 255 while preserving original RGB
        assert_eq!(cutout.get_pixel(15, 15).0, [120, 80, 40, 255]);
    }

    #[test]
    fn chronological_strokes_overwrite_earlier_opposing_strokes() {
        let keep_stroke = RefineStroke {
            radius: 5.0,
            keep: true,
            points: vec![[16.0, 16.0]],
        };
        let drop_stroke = RefineStroke {
            radius: 5.0,
            keep: false,
            points: vec![[18.0, 16.0]],
        };

        // Keep then Drop: overlapping center pixel (17, 16) becomes Drop, non-overlapping left (12, 16) stays Keep.
        let (k1, d1) = rasterize_stroke_masks(32, 32, &[keep_stroke.clone(), drop_stroke.clone()], 1.0, 0.0);
        assert_eq!(k1[16 * 32 + 17], 0);
        assert_eq!(d1[16 * 32 + 17], 255);
        assert_eq!(k1[16 * 32 + 12], 255);
        assert_eq!(d1[16 * 32 + 12], 0);

        // Drop then Keep: overlapping center pixel (17, 16) becomes Keep, non-overlapping right (22, 16) stays Drop.
        let (k2, d2) = rasterize_stroke_masks(32, 32, &[drop_stroke, keep_stroke], 1.0, 0.0);
        assert_eq!(k2[16 * 32 + 17], 255);
        assert_eq!(d2[16 * 32 + 17], 0);
        assert_eq!(k2[16 * 32 + 22], 0);
        assert_eq!(d2[16 * 32 + 22], 255);
    }

    #[test]
    fn sample_prompt_points_distributes_across_stroke() {
        let mut mask = vec![0u8; 100 * 100];
        for y in 45..55 {
            for x in 10..90 {
                mask[y * 100 + x] = 255;
            }
        }
        let pts = sample_prompt_points_from_mask(&mask, 100, 100, 6, 0);
        assert!(pts.len() >= 4 && pts.len() <= 6);
        assert!(pts.iter().all(|p| p.label == 0));
        let min_x = pts.iter().map(|p| p.x).fold(1.0f32, f32::min);
        let max_x = pts.iter().map(|p| p.x).fold(0.0f32, f32::max);
        assert!(max_x - min_x > 0.5, "points should span the stroke width");
    }

    #[test]
    fn sam2_refine_erases_drop_outline_with_zero_ghost_when_weights_present() {
        let dir = std::path::PathBuf::from(
            "/home/antigravity/.gemini/jetski/brain/v1/default/jetski_remote_agents_3p_devbox/01434f9b-1982-4f4d-9c69-df495ab3c33e/scratch/sam21",
        );
        if !crate::models_dl::video_tracker_installed_in(&dir) {
            return;
        }
        // Synthetic 256x256 image: red main subject square (x=30..120) + blue unwanted square (x=150..220).
        let mut orig = RgbImage::from_pixel(256, 256, image::Rgb([24, 28, 36]));
        let mut cutout = RgbaImage::from_pixel(256, 256, image::Rgba([24, 28, 36, 0]));
        for y in 60..190 {
            for x in 30..120 {
                orig.put_pixel(x, y, image::Rgb([220, 60, 50]));
                cutout.put_pixel(x, y, image::Rgba([220, 60, 50, 255]));
            }
            for x in 150..220 {
                orig.put_pixel(x, y, image::Rgb([50, 130, 230]));
                // Initially included in cutout; user paints Drop over it to remove it completely.
                cutout.put_pixel(x, y, image::Rgba([50, 130, 230, 255]));
            }
        }
        let drop_stroke = RefineStroke {
            radius: 18.0,
            keep: false,
            points: vec![[185.0, 90.0], [185.0, 125.0], [185.0, 160.0]],
        };
        let engine = refine_local_with_sam2_dir(
            &dir,
            &DynamicImage::ImageRgb8(orig),
            &mut cutout,
            &[drop_stroke],
        )
        .expect("sam2 refine should succeed");
        assert_eq!(engine, "SAM 2.1");
        // Main subject stays solid opaque.
        assert!(cutout.get_pixel(75, 125)[3] > 230);
        // Dropped object center and border must be completely erased (alpha == 0, no faint outline).
        assert_eq!(cutout.get_pixel(185, 125)[3], 0);
        assert_eq!(cutout.get_pixel(151, 125)[3], 0);
        assert_eq!(cutout.get_pixel(218, 125)[3], 0);
    }
}
