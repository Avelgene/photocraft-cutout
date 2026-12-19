import { invoke, convertFileSrc } from "@tauri-apps/api/core";
import { open, save } from "@tauri-apps/plugin-dialog";
import { openUrl, revealItemInDir } from "@tauri-apps/plugin-opener";
import { listen } from "@tauri-apps/api/event";
import { getVersion } from "@tauri-apps/api/app";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { captureVideoPreviewFrame, extractTrimmedVideoFrames } from "./videoDecoder";

// ---------- Types mirrored from the Rust backend ----------

interface LoadedImageInfo {
  path: string;
  width: number;
  height: number;
}

interface RemoveBackgroundResult {
  resultPath: string;
  width: number;
  height: number;
  elapsedMs: number;
  backend?: string | null; // what it ran on: "CPU" or a GPU technology such as "DirectML"
}

interface ExportInfo {
  originalSizeBytes: number | null;
  exportedSizeBytes: number;
}

interface ModelAvailability {
  key: string;
  available: boolean;
  sizeMb: number | null;
  description: string;
  name?: string | null; // display name, set for models the user imported
}

// ---------- DOM references ----------

const appTopbar = document.getElementById("appTopbar") as HTMLElement;
const workspaceToolbar = document.getElementById("workspaceToolbar") as HTMLElement;

const dropzone = document.getElementById("dropzone") as HTMLElement;
const fileInput = document.getElementById("fileInput") as HTMLInputElement;
const browseBtn = document.getElementById("browseBtn") as HTMLButtonElement;

const workspace = document.getElementById("workspace") as HTMLElement;
const fileNameEl = document.getElementById("fileName") as HTMLElement;
const fileDimsEl = document.getElementById("fileDims") as HTMLElement;
const imageBackBtn = document.getElementById("imageBackBtn") as HTMLButtonElement;
const removeBgBtn = document.getElementById("removeBgBtn") as HTMLButtonElement;
const cancelBtn = document.getElementById("cancelBtn") as HTMLButtonElement;

const originalImg = document.getElementById("originalImg") as HTMLImageElement;
const resultImg = document.getElementById("resultImg") as HTMLImageElement;
const resultPlaceholder = document.getElementById("resultPlaceholder") as HTMLElement;
const processingOverlay = document.getElementById("processingOverlay") as HTMLElement;
const processingLabel = document.getElementById("processingLabel") as HTMLElement;

const statusText = document.getElementById("statusText") as HTMLElement;
const exportBtn = document.getElementById("exportBtn") as HTMLButtonElement;
const toast = document.getElementById("toast") as HTMLElement;
const uiTooltip = document.getElementById("uiTooltip") as HTMLElement;

const settingsBtn = document.getElementById("settingsBtn") as HTMLButtonElement;
const settingsOverlay = document.getElementById("settingsOverlay") as HTMLElement;
const settingsCloseBtn = document.getElementById("settingsCloseBtn") as HTMLButtonElement;
const themeToggle = document.getElementById("themeToggle") as HTMLElement;
const alwaysReplaceCheck = document.getElementById("alwaysReplaceCheck") as HTMLInputElement;

const replaceConfirmOverlay = document.getElementById("replaceConfirmOverlay") as HTMLElement;
const replaceConfirmDesc = document.getElementById("replaceConfirmDesc") as HTMLElement;
const replaceAlwaysCheck = document.getElementById("replaceAlwaysCheck") as HTMLInputElement;
const replaceCancelBtn = document.getElementById("replaceCancelBtn") as HTMLButtonElement;
const replaceConfirmBtn = document.getElementById("replaceConfirmBtn") as HTMLButtonElement;

const modelSelect = document.getElementById("modelSelect") as HTMLSelectElement;

const originalFrame = document.getElementById("originalFrame") as HTMLElement;
const resultFrame = document.getElementById("resultFrame") as HTMLElement;
const originalZoomResetBtn = document.getElementById("originalZoomResetBtn") as HTMLButtonElement;
const resultZoomResetBtn = document.getElementById("resultZoomResetBtn") as HTMLButtonElement;

// ---------- Floating Hover Tooltips (enabled controls only) ----------

let tipTarget: HTMLElement | null = null;
let tipTimer: number | undefined;

function hideHoverTip() {
  window.clearTimeout(tipTimer);
  tipTimer = undefined;
  tipTarget = null;
  uiTooltip.classList.add("hidden");
}

function setTip(el: HTMLElement | null, text: string) {
  if (!el) return;
  if (text) {
    el.dataset.tip = text;
    if (tipTarget === el && !uiTooltip.classList.contains("hidden")) {
      uiTooltip.textContent = text;
    }
  } else {
    delete el.dataset.tip;
    if (tipTarget === el) hideHoverTip();
  }
}

function isControlDisabled(el: HTMLElement): boolean {
  if (el.matches(":disabled")) return true;
  if (el.getAttribute("aria-disabled") === "true") return true;
  return false;
}

function showHoverTipFor(el: HTMLElement) {
  if (isControlDisabled(el)) {
    hideHoverTip();
    return;
  }
  const text = el.dataset.tip?.trim();
  if (!text) {
    hideHoverTip();
    return;
  }
  uiTooltip.textContent = text;
  uiTooltip.classList.remove("hidden");
  const rect = el.getBoundingClientRect();
  const tipW = uiTooltip.offsetWidth;
  const tipH = uiTooltip.offsetHeight;
  const pad = 8;
  let left = rect.left + rect.width / 2 - tipW / 2;
  left = Math.max(pad, Math.min(window.innerWidth - tipW - pad, left));
  let top = rect.top - tipH - 8;
  if (top < pad) {
    top = Math.min(window.innerHeight - tipH - pad, rect.bottom + 8);
  }
  uiTooltip.style.left = `${Math.round(left)}px`;
  uiTooltip.style.top = `${Math.round(top)}px`;
}

document.addEventListener("pointermove", (e) => {
  const stack = document.elementsFromPoint(e.clientX, e.clientY);
  let found: HTMLElement | null = null;
  for (const node of stack) {
    if (node === uiTooltip) continue;
    const h = (node as HTMLElement).closest?.<HTMLElement>("[data-tip]");
    if (h && h.dataset.tip) {
      if (!isControlDisabled(h)) found = h;
      break;
    }
    if (node instanceof HTMLElement && node.classList.contains("settings-overlay") && !node.classList.contains("hidden")) {
      break;
    }
  }
  if (found === tipTarget) return;
  window.clearTimeout(tipTimer);
  tipTarget = found;
  if (!found) {
    uiTooltip.classList.add("hidden");
    return;
  }
  const target = found;
  tipTimer = window.setTimeout(() => {
    if (tipTarget === target) showHoverTipFor(target);
  }, 260);
});

window.addEventListener("pointerdown", hideHoverTip, true);
window.addEventListener("keydown", hideHoverTip, true);
window.addEventListener("wheel", hideHoverTip, { passive: true });
window.addEventListener("blur", hideHoverTip);

// ---------- Range Slider Accent Progress Fill ----------

function updateSliderFill(slider: HTMLInputElement) {
  const min = Number(slider.min) || 0;
  const max = Number(slider.max) || 100;
  const val = Number(slider.value) || 0;
  const pct = max > min ? ((val - min) / (max - min)) * 100 : 0;
  slider.style.setProperty("--slider-pct", `${Math.max(0, Math.min(100, pct))}%`);
}

function syncAllSliderFills() {
  for (const s of document.querySelectorAll<HTMLInputElement>('input[type="range"].edge-slider')) {
    updateSliderFill(s);
  }
}

document.addEventListener("input", (e) => {
  const target = e.target;
  if (target instanceof HTMLInputElement && target.type === "range" && target.classList.contains("edge-slider")) {
    updateSliderFill(target);
  }
});

// ---------- State ----------

let currentImagePath: string | null = null;
let currentSourceRgbPath: string | null = null;
let currentImageWidth = 0;
let currentImageHeight = 0;
let currentResultPath: string | null = null;
let hasCutoutResult = false; // true after Remove Background; false when Result holds an erased RGB photo
let currentSourceName: string | null = null; // the user's own photo, which names the exported files
let isProcessing = false;

const ALWAYS_REPLACE_STORAGE_KEY = "cutout-always-replace";
let alwaysReplaceImage = (() => {
  try {
    return window.localStorage.getItem(ALWAYS_REPLACE_STORAGE_KEY) === "true";
  } catch {
    return false;
  }
})();
alwaysReplaceCheck.checked = alwaysReplaceImage;

function setAlwaysReplaceImage(next: boolean) {
  alwaysReplaceImage = next;
  alwaysReplaceCheck.checked = next;
  replaceAlwaysCheck.checked = next;
  try {
    window.localStorage.setItem(ALWAYS_REPLACE_STORAGE_KEY, next ? "true" : "false");
  } catch {
    // ignore storage errors
  }
}

alwaysReplaceCheck.addEventListener("change", () => {
  setAlwaysReplaceImage(alwaysReplaceCheck.checked);
});

let pendingReplaceAction: (() => Promise<void> | void) | null = null;

function closeReplaceConfirmModal() {
  pendingReplaceAction = null;
  replaceConfirmOverlay.classList.add("hidden");
}

function requestReplaceCurrentImage(incomingLabel: string, onConfirm: () => Promise<void> | void) {
  const hasOpenWork = !!currentImagePath || (typeof videoMode !== "undefined" && videoMode);
  if (!hasOpenWork || alwaysReplaceImage) {
    void onConfirm();
    return;
  }
  pendingReplaceAction = onConfirm;
  replaceConfirmDesc.textContent = `Load ${incomingLabel}? This will replace the current workspace and any unsaved edits.`;
  replaceAlwaysCheck.checked = alwaysReplaceImage;
  replaceConfirmOverlay.classList.remove("hidden");
  replaceConfirmBtn.focus();
}

replaceCancelBtn.addEventListener("click", closeReplaceConfirmModal);
replaceConfirmBtn.addEventListener("click", () => {
  if (replaceAlwaysCheck.checked !== alwaysReplaceImage) {
    setAlwaysReplaceImage(replaceAlwaysCheck.checked);
  }
  const action = pendingReplaceAction;
  closeReplaceConfirmModal();
  if (action) void action();
});
replaceConfirmOverlay.addEventListener("click", (e) => {
  if (e.target === replaceConfirmOverlay) closeReplaceConfirmModal();
});

function setScreenView(view: "dropzone" | "workspace") {
  dropzone.classList.toggle("hidden", view !== "dropzone");
  workspace.classList.toggle("hidden", view !== "workspace");
  workspaceToolbar.classList.toggle("hidden", view !== "workspace");
  appTopbar.classList.toggle("is-dropzone", view === "dropzone");
}
setScreenView("dropzone");

// Remembers the folder the user last exported to, within this session, so
// repeated exports default to the same place instead of always opening
// wherever the OS's save dialog last happened to be.
let lastExportDir: string | null = null;

const SUPPORTED_EXTENSIONS = ["png", "jpg", "jpeg", "webp", "bmp", "tiff", "tif", "gif"];
const VIDEO_EXTENSIONS = ["mp4", "mov", "webm"];

function isVideoPath(path: string): boolean {
  return VIDEO_EXTENSIONS.includes(extOf(path));
}

// ---------- Helpers ----------

function showToast(message: string, isError = false) {
  toast.textContent = message;
  toast.classList.remove("hidden", "error");
  if (isError) toast.classList.add("error");
  window.clearTimeout((showToast as any)._t);
  (showToast as any)._t = window.setTimeout(() => {
    toast.classList.add("hidden");
  }, 3200);
}

function setStatus(message: string, kind: "" | "error" | "success" = "") {
  statusText.textContent = message;
  statusText.classList.remove("error", "success");
  if (kind) statusText.classList.add(kind);
}

// `resetZoom` is defined further down the file; this indirection lets
// resetWorkspace() call it without depending on declaration order.
function resetZoomIfReady() {
  if (typeof resetZoom === "function") resetZoom();
}

function isBlockingModalOpen(): boolean {
  return (
    !replaceConfirmOverlay.classList.contains("hidden") ||
    !settingsOverlay.classList.contains("hidden") ||
    (typeof welcomeOverlay !== "undefined" && !welcomeOverlay.classList.contains("hidden")) ||
    (typeof exportOverlay !== "undefined" && !exportOverlay.classList.contains("hidden"))
  );
}

function isAnyTaskBusy(): boolean {
  return (
    isProcessing ||
    (typeof touchupBusy !== "undefined" && touchupBusy) ||
    (typeof eraseBusy !== "undefined" && eraseBusy) ||
    (typeof pcBusy !== "undefined" && pcBusy)
  );
}

function extOf(path: string): string {
  const dot = path.lastIndexOf(".");
  return dot === -1 ? "" : path.slice(dot + 1).toLowerCase();
}

/** The name of the user's own photo or clip without its extension, which exported files are named after. */
function sourceStem(): string {
  const fallback = typeof videoMode !== "undefined" && videoMode ? videoPath : currentImagePath;
  return (currentSourceName ?? fallback ?? "cutout").split(/[\\/]/).pop()?.replace(/\.[^.]+$/, "") ?? "cutout";
}

/**
 * Builds an exported file's name (without the extension) from the user's
 * pattern: {name} is the original file name. Legacy {n} tokens from older
 * presets are stripped cleanly so they never appear literally in filenames.
 */
function expandFileTemplate(template: string, name: string): string {
  const pattern = template.trim() || DEFAULT_FILE_TEMPLATE;
  const text = pattern
    .split("{name}")
    .join(name)
    .replace(/[-_\s]*\{n\}[-_\s]*/g, (m) => (m.startsWith("-") && m.endsWith("-") ? "-" : ""));
  const clean = text
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, "")
    .trim()
    .replace(/[-_.\s]+$/, "");
  return clean || `${name}-cutout`;
}

function resetImageOrientation() {
  if (typeof exportOptions === "undefined") return;
  exportOptions.flipH = false;
  exportOptions.flipV = false;
}

function resetWorkspace() {
  resetZoomIfReady();
  closeExportModal();
  closeReplaceConfirmModal();
  if (typeof exitVideoMode === "function") exitVideoMode();
  currentImagePath = null;
  currentSourceRgbPath = null;
  currentImageWidth = 0;
  currentImageHeight = 0;
  currentResultPath = null;
  hasCutoutResult = false;
  currentSourceName = null;
  isProcessing = false;
  resetImageOrientation();
  if (touchupActive) endTouchup();
  if (eraseActive) endErase();
  if (typeof clearWorkspaceHistory === "function") clearWorkspaceHistory();
  void invoke("clear_session_files").catch(() => {});

  originalImg.src = "";
  originalImg.classList.remove("hidden");
  resultImg.src = "";
  resultImg.classList.add("hidden");
  resultPlaceholder.classList.remove("hidden");
  processingOverlay.classList.add("hidden");

  setResultActionsEnabled(false);
  clearPhotoCraftLayerContext();
  syncPhotoCraftEditContext();
  removeBgBtn.disabled = false;
  removeBgBtn.classList.remove("hidden", "btn-secondary");
  removeBgBtn.classList.add("btn-primary");
  removeBgBtn.textContent = "Remove Background";
  cancelBtn.classList.add("hidden");
  if (typeof eraseBtn !== "undefined") eraseBtn.disabled = false;
  setStatus("");
  if (typeof updateExportUi === "function") updateExportUi();
  if (typeof syncUndoRedoButtons === "function") syncUndoRedoButtons();

  setScreenView("dropzone");
}

async function loadImageFromPath(path: string) {
  if (isVideoPath(path)) {
    await loadVideoFromPath(path);
    return;
  }
  const ext = extOf(path);
  if (!SUPPORTED_EXTENSIONS.includes(ext)) {
    showToast(`Unsupported file type: .${ext || "?"}. Use PNG, JPG, WebP, GIF, or MP4.`, true);
    return;
  }
  if (ext === "gif" || ext === "webp") {
    try {
      const probe = await invoke<AnimationProbe>("probe_animated_image", { path });
      if (probe.isAnimated) {
        await loadAnimatedImageFromPath(path);
        return;
      }
    } catch (err) {
      console.warn("probe_animated_image failed; loading as still image:", err);
    }
  }

  if (typeof exitVideoMode === "function") exitVideoMode();
  setStatus("Loading image…");
  try {
    const info = await invoke<LoadedImageInfo>("load_image", { path });

    currentImagePath = info.path;
    currentSourceRgbPath = info.path;
    currentImageWidth = info.width;
    currentImageHeight = info.height;
    currentSourceName = info.path;
    clearPhotoCraftLayerContext();
    syncPhotoCraftEditContext();
    if (touchupActive) endTouchup();
    if (eraseActive) endErase();
    void invoke("clear_session_files").catch(() => {});

    currentResultPath = null;
    hasCutoutResult = false;
    resetImageOrientation();
    resultImg.src = "";
    resetZoomIfReady();

    const loadedPath = info.path;
    originalImg.classList.remove("hidden");
    originalImg.onerror = async () => {
      originalImg.onerror = null; // one fallback attempt only, never a loop
      if (currentImagePath !== loadedPath) return; // image was replaced or cleared
      try {
        const previewPath = await invoke<string>("generate_preview", { path: loadedPath });
        if (currentImagePath === loadedPath) originalImg.src = convertFileSrc(previewPath);
      } catch (err) {
        console.error("generate_preview failed:", err);
        showToast("Preview unavailable. Background removal still works.", true);
      }
    };
    originalImg.src = convertFileSrc(info.path);
    resultImg.classList.add("hidden");
    resultPlaceholder.classList.remove("hidden");

    const shortName = info.path.split(/[\\/]/).pop() ?? info.path;
    fileNameEl.textContent = shortName;
    fileDimsEl.textContent = `${info.width} × ${info.height}px`;

    setResultActionsEnabled(false);
    removeBgBtn.disabled = false;
    if (typeof eraseBtn !== "undefined") eraseBtn.disabled = false;
    setStatus("");
    updateExportUi();
    initWorkspaceHistory(info.path);

    setScreenView("workspace");
  } catch (err) {
    console.error("load_image failed:", err);
    showToast(readableError(err), true);
    setStatus("Failed to load image.", "error");
  }
}

function readableError(err: unknown): string {
  if (typeof err === "string") return err;
  if (err && typeof err === "object" && "message" in err) return String((err as any).message);
  return "Something went wrong. Check the logs for details.";
}

function fileNameOf(path: string): string {
  return path.split(/[\\/]/).pop() ?? path;
}

// ---------- Drag & drop (browser-level, for visual feedback) ----------

let dragCounter = 0;

dropzone.addEventListener("dragenter", (e) => {
  e.preventDefault();
  dragCounter++;
  dropzone.classList.add("drag-over");
});

dropzone.addEventListener("dragover", (e) => {
  e.preventDefault();
});

dropzone.addEventListener("dragleave", (e) => {
  e.preventDefault();
  dragCounter = Math.max(0, dragCounter - 1);
  if (dragCounter === 0) dropzone.classList.remove("drag-over");
});

dropzone.addEventListener("drop", (e) => {
  e.preventDefault();
  dragCounter = 0;
  dropzone.classList.remove("drag-over");
  // Actual file path resolution happens via Tauri's native drag-drop event
  // (registered below), since browser File objects don't expose real FS paths
  // reliably across platforms in a webview context.
});

getCurrentWebview().onDragDropEvent((event) => {
  if (event.payload.type === "over") {
    if (!isBlockingModalOpen() && !isAnyTaskBusy()) {
      dropzone.classList.add("drag-over");
    }
  } else if (event.payload.type === "drop") {
    dropzone.classList.remove("drag-over");
    if (isBlockingModalOpen() || isAnyTaskBusy()) return;

    const paths = event.payload.paths;
    if (!paths || paths.length === 0) return;

    const supported = paths.filter((p) => SUPPORTED_EXTENSIONS.includes(extOf(p)) || isVideoPath(p));
    if (supported.length === 0) {
      showToast("Drop a supported image (PNG, JPG, WebP) or MP4 video.", true);
      return;
    }

    const picked = supported[0];
    const extraSkipped = paths.length > 1;
    requestReplaceCurrentImage(`"${fileNameOf(picked)}"`, async () => {
      await loadImageFromPath(picked);
      if (extraSkipped) {
        showToast(`Opened "${fileNameOf(picked)}".`);
      }
    });
  } else {
    dropzone.classList.remove("drag-over");
  }
});

// ---------- Open file button ----------

browseBtn.addEventListener("click", async () => {
  try {
    const selected = await open({
      multiple: false,
      filters: [
        { name: "Images & Video", extensions: [...SUPPORTED_EXTENSIONS, ...VIDEO_EXTENSIONS] },
        { name: "Images", extensions: SUPPORTED_EXTENSIONS },
        { name: "Videos", extensions: VIDEO_EXTENSIONS },
      ],
    });
    if (typeof selected === "string") {
      await loadImageFromPath(selected);
    }
  } catch (err) {
    console.error("open dialog failed:", err);
    showToast(readableError(err), true);
  }
});

// Fallback hidden <input type=file> is kept for environments where the dialog
// plugin isn't available; browseBtn primarily drives the dialog plugin above.
fileInput.addEventListener("change", () => {
  // Not used directly since we rely on the native dialog plugin for real
  // filesystem paths; left as a safety no-op.
});

// ---------- New image ----------

imageBackBtn.addEventListener("click", () => {
  resetWorkspace();
});

// ---------- Remove background ----------

removeBgBtn.addEventListener("click", async () => {
  if (typeof videoMode !== "undefined" && videoMode) {
    await runVideoRemoval();
    return;
  }
  if (!currentImagePath || isProcessing) return;
  if (touchupActive) endTouchup();
  if (eraseActive) endErase();
  warnIfHeavyModel(modelSelect.value);

  isProcessing = true;
  removeBgBtn.disabled = true;
  removeBgBtn.classList.add("hidden");
  cancelBtn.classList.remove("hidden");
  eraseBtn.disabled = true;
  setResultActionsEnabled(false);
  syncUndoRedoButtons();
  resultPlaceholder.classList.add("hidden");
  resultImg.classList.add("hidden");
  processingOverlay.classList.remove("hidden");
  processingLabel.textContent = "Removing background…";
  setStatus("Processing…");

  try {
    const sourcePath = currentSourceRgbPath ?? currentImagePath;
    const result = await invoke<RemoveBackgroundResult>("remove_background", {
      path: sourcePath,
      model: modelSelect.value || null,
    });

    currentResultPath = result.resultPath;
    hasCutoutResult = true;
    const src = convertFileSrc(result.resultPath);
    resultImg.src = src.startsWith("data:") ? src : `${src}?t=${Date.now()}`;
    resultImg.classList.remove("hidden");
    resultPlaceholder.classList.add("hidden");
    if (hasResultEffects()) void refreshResultPreview();

    setResultActionsEnabled(true);
    commitWorkspaceSnapshot("Remove Background");
    setStatus(
      `Done in ${(result.elapsedMs / 1000).toFixed(1)}s${backendNote(result.backend)}`,
      "success",
    );
  } catch (err) {
    const message = readableError(err);
    if (message === "Cancelled.") {
      setStatus("Cancelled.");
    } else {
      console.error("remove_background failed:", err);
      showToast(message, true);
      setStatus("Background removal failed.", "error");
    }
    if (currentResultPath) {
      resultImg.classList.remove("hidden");
      setResultActionsEnabled(true);
    } else {
      resultPlaceholder.classList.remove("hidden");
    }
  } finally {
    isProcessing = false;
    removeBgBtn.disabled = false;
    removeBgBtn.classList.remove("hidden");
    cancelBtn.classList.add("hidden");
    eraseBtn.disabled = false;
    processingOverlay.classList.add("hidden");
    syncUndoRedoButtons();
  }
});

cancelBtn.addEventListener("click", async () => {
  cancelBtn.disabled = true;
  processingLabel.textContent = "Cancelling…";
  try {
    if (typeof videoMode !== "undefined" && videoMode) {
      cancelVideoProcessing();
    } else {
      await invoke("cancel_processing");
    }
  } catch (err) {
    console.error("cancel_processing failed:", err);
  } finally {
    cancelBtn.disabled = false;
  }
});

// ---------- Style & Export options ----------

type ExportFormat = "png" | "jpg" | "webp";
type BackgroundMode = "transparent" | "color" | "image" | "gradient" | "blur";

interface ExportOptions {
  format: ExportFormat;
  bgMode: BackgroundMode;
  color: string; // always "#rrggbb", lowercase
  bgImagePath: string | null; // picture to put behind the cutout (Image mode)
  edge: number; // -100 (sharper) to 100 (softer), 0 = as the AI made it
  shadow: number; // shadow strength, 0 (off) to 100
  shadowAngle: number; // shadow direction angle in degrees (0=right, 90=down default, 180=left, 270=up)
  shadowMode: "outer" | "inner"; // outer drop shadow or inner recessed embed shadow
  defringe: number; // color defringe strength, 0 (off) to 100
  grow: number; // -100 (shrink the cutout) to 100 (grow it), 0 = as the AI made it
  autoCrop: boolean; // trim empty space around the subject
  brightness: number; // -100 to 100, 0 = unchanged
  contrast: number; // -100 to 100
  saturation: number; // -100 to 100
  flipH: boolean;
  flipV: boolean;
  outline: number; // outline width, 0 (off) to 100
  outlineColor: string; // "#rrggbb"
  gradientFrom: string; // "#rrggbb"
  gradientTo: string; // "#rrggbb"
  gradientAngle: number; // degrees, 0 = upwards (like CSS)
  blurBg: number; // blurred-photo background strength, 5 to 100
  fileName: string; // pattern for exported file names: {name} = original name
}

interface Hsv {
  h: number; // 0-360, 0 at the top of the wheel, clockwise
  s: number; // 0-1, 0 at the centre, 1 at the edge
  v: number; // 0-1, brightness
}

const EXPORT_STORAGE_KEY = "cutout-export-options";
const ACTIVE_PRESET_STORAGE_KEY = "cutout-active-preset";
const DEFAULT_FILE_TEMPLATE = "{name}-cutout";
const STYLE_NAME_MAX_CHARS = 15;
const FORMAT_LABELS: Record<ExportFormat, string> = { png: "PNG", jpg: "JPG", webp: "WebP" };
const FORMAT_DIALOG_NAMES: Record<ExportFormat, string> = {
  png: "PNG Image",
  jpg: "JPEG Image",
  webp: "WebP Image",
};
const WHEEL_RADIUS = 80;

const exportOverlay = document.getElementById("exportOverlay") as HTMLElement;
const exportPopover = document.getElementById("exportPopover") as HTMLElement;
const exportTabs = document.getElementById("exportTabs") as HTMLElement;
const exportCancelBtn = document.getElementById("exportCancelBtn") as HTMLButtonElement;
const exportApplyBtn = document.getElementById("exportApplyBtn") as HTMLButtonElement;
const formatToggle = document.getElementById("formatToggle") as HTMLElement;
const exportSettingsHint = document.getElementById("exportSettingsHint") as HTMLElement;
const bgModeToggle = document.getElementById("bgModeToggle") as HTMLElement;
const colorPicker = document.getElementById("colorPicker") as HTMLElement;
const colorWheel = document.getElementById("colorWheel") as HTMLElement;
const colorWheelShade = document.getElementById("colorWheelShade") as HTMLElement;
const colorWheelThumb = document.getElementById("colorWheelThumb") as HTMLElement;
const valueSlider = document.getElementById("valueSlider") as HTMLInputElement;
const colorPreview = document.getElementById("colorPreview") as HTMLElement;
const hexInput = document.getElementById("hexInput") as HTMLInputElement;
const colorSwatches = document.getElementById("colorSwatches") as HTMLElement;
const exportHint = document.getElementById("exportHint") as HTMLElement;
const imagePicker = document.getElementById("imagePicker") as HTMLElement;
const chooseBgImageBtn = document.getElementById("chooseBgImageBtn") as HTMLButtonElement;
const bgImageName = document.getElementById("bgImageName") as HTMLElement;
const edgeSlider = document.getElementById("edgeSlider") as HTMLInputElement;
const edgeResetBtn = document.getElementById("edgeResetBtn") as HTMLButtonElement;
const appVersion = document.getElementById("appVersion") as HTMLElement;
const shadowSlider = document.getElementById("shadowSlider") as HTMLInputElement;
const shadowModeToggle = document.getElementById("shadowModeToggle") as HTMLElement;
const shadowDialWrap = document.getElementById("shadowDialWrap") as HTMLElement;
const shadowAngleDial = document.getElementById("shadowAngleDial") as HTMLButtonElement;
const shadowDialNeedle = document.getElementById("shadowDialNeedle") as unknown as SVGLineElement;
const shadowAngleReadout = document.getElementById("shadowAngleReadout") as HTMLElement;
const growSlider = document.getElementById("growSlider") as HTMLInputElement;
const defringeSlider = document.getElementById("defringeSlider") as HTMLInputElement;
const autoCropToggle = document.getElementById("autoCropToggle") as HTMLElement;
const gradientPicker = document.getElementById("gradientPicker") as HTMLElement;
const gradientFrom = document.getElementById("gradientFrom") as HTMLInputElement;
const gradientTo = document.getElementById("gradientTo") as HTMLInputElement;
const gradientAngle = document.getElementById("gradientAngle") as HTMLInputElement;
const blurPicker = document.getElementById("blurPicker") as HTMLElement;
const blurSlider = document.getElementById("blurSlider") as HTMLInputElement;
const outlineSlider = document.getElementById("outlineSlider") as HTMLInputElement;
const outlineColor = document.getElementById("outlineColor") as HTMLInputElement;
const brightnessSlider = document.getElementById("brightnessSlider") as HTMLInputElement;
const contrastSlider = document.getElementById("contrastSlider") as HTMLInputElement;
const saturationSlider = document.getElementById("saturationSlider") as HTMLInputElement;
const colorAdjustResetBtn = document.getElementById("colorAdjustResetBtn") as HTMLButtonElement;
const flipHBtn = document.getElementById("flipHBtn") as HTMLButtonElement;
const flipVBtn = document.getElementById("flipVBtn") as HTMLButtonElement;
const undoBtn = document.getElementById("undoBtn") as HTMLButtonElement;
const redoBtn = document.getElementById("redoBtn") as HTMLButtonElement;
const presetSelect = document.getElementById("presetSelect") as HTMLSelectElement;
const presetName = document.getElementById("presetName") as HTMLInputElement;
const presetSaveBtn = document.getElementById("presetSaveBtn") as HTMLButtonElement;
const presetDeleteBtn = document.getElementById("presetDeleteBtn") as HTMLButtonElement;
const presetDropup = document.getElementById("presetDropup") as HTMLElement;
const eyedropperBtn = document.getElementById("eyedropperBtn") as HTMLButtonElement;
const exportOptionsBtn = document.getElementById("exportOptionsBtn") as HTMLButtonElement;
const customOnnxToggleBtn = document.getElementById("customOnnxToggleBtn") as HTMLButtonElement;
const customOnnxForm = document.getElementById("customOnnxForm") as HTMLElement;
const addModelChooseBtn = document.getElementById("addModelChooseBtn") as HTMLButtonElement;
const addModelFile = document.getElementById("addModelFile") as HTMLElement;
const addModelName = document.getElementById("addModelName") as HTMLInputElement;
const addModelDesc = document.getElementById("addModelDesc") as HTMLInputElement;
const addModelKind = document.getElementById("addModelKind") as HTMLSelectElement;
const addModelSize = document.getElementById("addModelSize") as HTMLInputElement;
const addModelBtn = document.getElementById("addModelBtn") as HTMLButtonElement;
const customModelList = document.getElementById("customModelList") as HTMLElement;
const touchupBtn = document.getElementById("touchupBtn") as HTMLButtonElement;
const copyBtn = document.getElementById("copyBtn") as HTMLButtonElement;
const touchupBar = document.getElementById("touchupBar") as HTMLElement;
const brushSize = document.getElementById("brushSize") as HTMLInputElement;
const brushSizeVal = document.getElementById("brushSizeVal") as HTMLElement;
const touchupCloseBtn = document.getElementById("touchupCloseBtn") as HTMLButtonElement;
const refineCanvas = document.getElementById("refineCanvas") as HTMLCanvasElement;
const refineDropCanvas = document.getElementById("refineDropCanvas") as HTMLCanvasElement;
const refineClearBtn = document.getElementById("refineClearBtn") as HTMLButtonElement;
const refineApplyBtn = document.getElementById("refineApplyBtn") as HTMLButtonElement;
const originalModePill = document.getElementById("originalModePill") as HTMLElement;
const resultModePill = document.getElementById("resultModePill") as HTMLElement;
const brushCursor = document.getElementById("brushCursor") as HTMLElement;
const fileNameTemplate = document.getElementById("fileNameTemplate") as HTMLInputElement;

/** Accepts "#rgb" or "#rrggbb" (the # is optional); returns "#rrggbb" or null. */
function normalizeHex(input: unknown): string | null {
  if (typeof input !== "string") return null;
  let hex = input.trim().replace(/^#/, "");
  if (/^[0-9a-fA-F]{3}$/.test(hex)) {
    hex = hex
      .split("")
      .map((c) => c + c)
      .join("");
  }
  return /^[0-9a-fA-F]{6}$/.test(hex) ? `#${hex.toLowerCase()}` : null;
}

function hexToHsv(hex: string): Hsv {
  const r = parseInt(hex.slice(1, 3), 16) / 255;
  const g = parseInt(hex.slice(3, 5), 16) / 255;
  const b = parseInt(hex.slice(5, 7), 16) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;

  let h = 0;
  if (d !== 0) {
    if (max === r) h = ((g - b) / d) % 6;
    else if (max === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    h *= 60;
    if (h < 0) h += 360;
  }
  return { h, s: max === 0 ? 0 : d / max, v: max };
}

function hsvToHex({ h, s, v }: Hsv): string {
  const c = v * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = v - c;

  let r = 0;
  let g = 0;
  let b = 0;
  if (h < 60) [r, g, b] = [c, x, 0];
  else if (h < 120) [r, g, b] = [x, c, 0];
  else if (h < 180) [r, g, b] = [0, c, x];
  else if (h < 240) [r, g, b] = [0, x, c];
  else if (h < 300) [r, g, b] = [x, 0, c];
  else [r, g, b] = [c, 0, x];

  const part = (n: number) =>
    Math.round((n + m) * 255)
      .toString(16)
      .padStart(2, "0");
  return `#${part(r)}${part(g)}${part(b)}`;
}

function defaultExportOptions(): ExportOptions {
  return {
    format: "png",
    bgMode: "transparent",
    color: "#ffffff",
    bgImagePath: null,
    edge: 0,
    shadow: 0,
    shadowAngle: 90,
    shadowMode: "outer",
    defringe: 0,
    grow: 0,
    autoCrop: false,
    brightness: 0,
    contrast: 0,
    saturation: 0,
    flipH: false,
    flipV: false,
    outline: 0,
    outlineColor: "#ffffff",
    gradientFrom: "#6c8cff",
    gradientTo: "#ff8f6b",
    gradientAngle: 135,
    blurBg: 50,
    fileName: DEFAULT_FILE_TEMPLATE,
  };
}

function normalizeExportOptions(parsed: any): ExportOptions {
  const fallback = defaultExportOptions();
  if (!parsed || typeof parsed !== "object") return fallback;
  const rawAngle = typeof parsed.shadowAngle === "number" && Number.isFinite(parsed.shadowAngle)
    ? ((Math.round(parsed.shadowAngle) % 360) + 360) % 360
    : 90;
  return {
    format: parsed.format === "jpg" || parsed.format === "webp" ? parsed.format : "png",
    bgMode:
      parsed.bgMode === "color" ||
      parsed.bgMode === "image" ||
      parsed.bgMode === "gradient" ||
      parsed.bgMode === "blur"
        ? parsed.bgMode
        : "transparent",
    color: normalizeHex(parsed.color) ?? fallback.color,
    bgImagePath: typeof parsed.bgImagePath === "string" && parsed.bgImagePath ? parsed.bgImagePath : null,
    edge: typeof parsed.edge === "number" ? Math.max(-100, Math.min(100, Math.round(parsed.edge))) : 0,
    shadow: typeof parsed.shadow === "number" ? Math.max(0, Math.min(100, Math.round(parsed.shadow))) : 0,
    shadowAngle: rawAngle,
    shadowMode: parsed.shadowMode === "inner" ? "inner" : "outer",
    defringe: typeof parsed.defringe === "number" ? Math.max(0, Math.min(100, Math.round(parsed.defringe))) : 0,
    grow: typeof parsed.grow === "number" ? Math.max(-100, Math.min(100, Math.round(parsed.grow))) : 0,
    autoCrop: parsed.autoCrop === true,
    brightness: clampInt(parsed.brightness, -100, 100, 0),
    contrast: clampInt(parsed.contrast, -100, 100, 0),
    saturation: clampInt(parsed.saturation, -100, 100, 0),
    flipH: parsed.flipH === true,
    flipV: parsed.flipV === true,
    outline: clampInt(parsed.outline, 0, 100, 0),
    outlineColor: normalizeHex(parsed.outlineColor) ?? fallback.outlineColor,
    gradientFrom: normalizeHex(parsed.gradientFrom) ?? fallback.gradientFrom,
    gradientTo: normalizeHex(parsed.gradientTo) ?? fallback.gradientTo,
    gradientAngle: clampInt(parsed.gradientAngle, 0, 360, 135),
    blurBg: clampInt(parsed.blurBg, 5, 100, 50),
    fileName:
      typeof parsed.fileName === "string" && parsed.fileName.trim()
        ? parsed.fileName.slice(0, 80)
        : DEFAULT_FILE_TEMPLATE,
  };
}

function loadExportOptions(): ExportOptions {
  try {
    const raw = window.localStorage.getItem(EXPORT_STORAGE_KEY);
    if (!raw) return defaultExportOptions();
    const opts = normalizeExportOptions(JSON.parse(raw));
    // Per-image flip never persists across sessions.
    opts.flipH = false;
    opts.flipV = false;
    return opts;
  } catch {
    return defaultExportOptions();
  }
}

function loadActivePresetName(): string | null {
  try {
    const raw = window.localStorage.getItem(ACTIVE_PRESET_STORAGE_KEY);
    return raw && raw.trim() ? raw.trim() : null;
  } catch {
    return null;
  }
}

let activePresetName: string | null = loadActivePresetName();

function setActivePresetName(name: string | null) {
  activePresetName = name && name.trim() ? name.trim() : null;
  try {
    if (activePresetName) window.localStorage.setItem(ACTIVE_PRESET_STORAGE_KEY, activePresetName);
    else window.localStorage.removeItem(ACTIVE_PRESET_STORAGE_KEY);
  } catch {
    // ignore storage errors
  }
}

function saveExportOptions() {
  try {
    // Save export preferences without per-image Flip transforms.
    const toStore: ExportOptions = { ...exportOptions, flipH: false, flipV: false };
    window.localStorage.setItem(EXPORT_STORAGE_KEY, JSON.stringify(toStore));
  } catch (err) {
    console.warn("couldn't save export options:", err);
  }
}

const exportOptions: ExportOptions = loadExportOptions();
let hsv: Hsv = hexToHsv(exportOptions.color);

/** Source image to use for Blurred background (respects any Object Eraser passes). */
function currentBlurSourcePath(): string | null {
  return currentSourceRgbPath ?? currentImagePath;
}

/** Compares only Style fields (Background + Edges & Effects), leaving Saving config independent. */
function exportOptionsMatchPreset(a: ExportOptions, b: ExportOptions): boolean {
  return (
    a.bgMode === b.bgMode &&
    a.color === b.color &&
    a.bgImagePath === b.bgImagePath &&
    a.edge === b.edge &&
    a.shadow === b.shadow &&
    a.shadowAngle === b.shadowAngle &&
    a.shadowMode === b.shadowMode &&
    a.defringe === b.defringe &&
    a.grow === b.grow &&
    a.brightness === b.brightness &&
    a.contrast === b.contrast &&
    a.saturation === b.saturation &&
    a.outline === b.outline &&
    a.outlineColor === b.outlineColor &&
    a.gradientFrom === b.gradientFrom &&
    a.gradientTo === b.gradientTo &&
    a.gradientAngle === b.gradientAngle &&
    a.blurBg === b.blurBg
  );
}

/** Extracts only Style fields so applying a Style preset never overwrites Saving config or Flip. */
function pickStyleFields(opts: ExportOptions): Partial<ExportOptions> {
  return {
    bgMode: opts.bgMode,
    color: opts.color,
    bgImagePath: opts.bgImagePath,
    edge: opts.edge,
    shadow: opts.shadow,
    shadowAngle: opts.shadowAngle,
    shadowMode: opts.shadowMode,
    defringe: opts.defringe,
    grow: opts.grow,
    brightness: opts.brightness,
    contrast: opts.contrast,
    saturation: opts.saturation,
    outline: opts.outline,
    outlineColor: opts.outlineColor,
    gradientFrom: opts.gradientFrom,
    gradientTo: opts.gradientTo,
    gradientAngle: opts.gradientAngle,
    blurBg: opts.blurBg,
  };
}

/** All the look-changing settings, as the single `effects` object the backend commands take. */
function effectParams() {
  return {
    effects: {
      edge: exportOptions.edge,
      grow: exportOptions.grow,
      defringe: exportOptions.defringe,
      shadow: exportOptions.shadow,
      shadowAngle: exportOptions.shadowAngle,
      shadowMode: exportOptions.shadowMode,
      autoCrop: exportOptions.autoCrop,
      brightness: exportOptions.brightness,
      contrast: exportOptions.contrast,
      saturation: exportOptions.saturation,
      flipH: exportOptions.flipH,
      flipV: exportOptions.flipV,
      outline: exportOptions.outline,
      outlineColor: exportOptions.outlineColor,
      gradient:
        exportOptions.bgMode === "gradient"
          ? { from: exportOptions.gradientFrom, to: exportOptions.gradientTo, angle: exportOptions.gradientAngle }
          : null,
      blurBg: exportOptions.bgMode === "blur" ? exportOptions.blurBg : 0,
    },
  };
}

/**
 * True when any of those settings changes the result image itself, so the
 * backend has to build a preview. A gradient is not in this list: the Result
 * pane draws it behind the image with CSS, like a solid color.
 */
function hasResultEffects(): boolean {
  const e = effectParams().effects;
  return (
    e.edge !== 0 ||
    e.grow !== 0 ||
    e.defringe !== 0 ||
    e.shadow !== 0 ||
    e.autoCrop ||
    e.brightness !== 0 ||
    e.contrast !== 0 ||
    e.saturation !== 0 ||
    e.flipH ||
    e.flipV ||
    e.outline !== 0 ||
    e.blurBg !== 0
  );
}

/** The color sent to the backend, or null when no solid color is wanted. */
function effectiveBackground(): string | null {
  return exportOptions.bgMode === "color" ? exportOptions.color : null;
}

/** The picture sent to the backend, or null. Image mode with no picture chosen yet means none. */
function effectiveBackgroundImage(): string | null {
  return exportOptions.bgMode === "image" ? exportOptions.bgImagePath : null;
}

/** Solid color the user will get behind the cutout, or null for none. JPG can't be transparent, so it is white. */
function previewBackground(): string | null {
  if (exportOptions.bgMode === "color") return exportOptions.color;
  if (effectiveBackgroundImage()) return null; // the picture is shown instead
  if (exportOptions.bgMode === "gradient" || exportOptions.bgMode === "blur") return null;
  return exportOptions.format === "jpg" ? "#ffffff" : null;
}

function renderColorPicker(updateHexField: boolean) {
  const radius = (colorWheel.offsetWidth || 148) / 2 || WHEEL_RADIUS;
  const rad = (hsv.h * Math.PI) / 180;
  colorWheelThumb.style.left = `${radius + Math.sin(rad) * hsv.s * radius}px`;
  colorWheelThumb.style.top = `${radius - Math.cos(rad) * hsv.s * radius}px`;
  colorWheelShade.style.opacity = String(1 - hsv.v);

  valueSlider.value = String(Math.round(hsv.v * 100));
  valueSlider.style.background = `linear-gradient(to right, #000000, ${hsvToHex({ h: hsv.h, s: hsv.s, v: 1 })})`;

  const hex = hsvToHex(hsv);
  colorPreview.style.backgroundColor = hex;
  if (updateHexField) hexInput.value = hex.toUpperCase();
}

function renderShadowDial() {
  const rad = (exportOptions.shadowAngle * Math.PI) / 180;
  const nx = 18 + Math.cos(rad) * 11.2;
  const ny = 18 + Math.sin(rad) * 11.2;
  shadowDialNeedle.setAttribute("x2", nx.toFixed(2));
  shadowDialNeedle.setAttribute("y2", ny.toFixed(2));
  shadowAngleReadout.textContent = `${Math.round(exportOptions.shadowAngle)}\u00b0`;

  const shadowOff = exportOptions.shadow === 0;
  shadowAngleDial.disabled = shadowOff;
  shadowDialWrap.classList.toggle("disabled", shadowOff);
  for (const btn of shadowModeToggle.querySelectorAll<HTMLButtonElement>(".theme-option")) {
    btn.classList.toggle("active", btn.dataset.shadowMode === exportOptions.shadowMode);
    btn.disabled = shadowOff;
  }
  setTip(
    shadowAngleDial,
    shadowOff ? "" : `${Math.round(exportOptions.shadowAngle)}\u00b0 (double-click resets)`,
  );
}

function formatStyleButtonText(name: string, modified: boolean): { text: string; truncated: boolean } {
  const suffix = modified ? "*" : "";
  const maxBase = STYLE_NAME_MAX_CHARS - suffix.length;
  if (name.length > maxBase) {
    return {
      text: `${name.slice(0, Math.max(1, maxBase - 1))}\u2026${suffix}`,
      truncated: true,
    };
  }
  return { text: `${name}${suffix}`, truncated: false };
}

/** Refreshes everything that depends on the export & style options. */
function updateExportUi(updateHexField = true) {
  for (const btn of formatToggle.querySelectorAll<HTMLButtonElement>(".theme-option")) {
    btn.classList.toggle("active", btn.dataset.format === exportOptions.format);
  }
  for (const btn of bgModeToggle.querySelectorAll<HTMLButtonElement>(".theme-option")) {
    btn.classList.toggle("active", btn.dataset.bgMode === exportOptions.bgMode);
  }

  const showPicker = exportOptions.bgMode === "color";
  colorPicker.classList.toggle("hidden", !showPicker);
  if (showPicker) renderColorPicker(updateHexField);

  const imageMode = exportOptions.bgMode === "image";
  imagePicker.classList.toggle("hidden", !imageMode);
  bgImageName.textContent = exportOptions.bgImagePath
    ? fileNameOf(exportOptions.bgImagePath)
    : "No image chosen";

  const gradientCss =
    exportOptions.bgMode === "gradient"
      ? `linear-gradient(${exportOptions.gradientAngle}deg, ${exportOptions.gradientFrom}, ${exportOptions.gradientTo})`
      : null;
  gradientPicker.classList.toggle("hidden", exportOptions.bgMode !== "gradient");
  gradientFrom.value = exportOptions.gradientFrom;
  gradientTo.value = exportOptions.gradientTo;
  gradientAngle.value = String(exportOptions.gradientAngle);
  blurPicker.classList.toggle("hidden", exportOptions.bgMode !== "blur");
  blurSlider.value = String(exportOptions.blurBg);

  edgeSlider.value = String(exportOptions.edge);
  shadowSlider.value = String(exportOptions.shadow);
  renderShadowDial();
  growSlider.value = String(exportOptions.grow);
  defringeSlider.value = String(exportOptions.defringe);
  for (const btn of autoCropToggle.querySelectorAll<HTMLButtonElement>(".theme-option")) {
    btn.classList.toggle("active", (btn.dataset.autocrop === "on") === exportOptions.autoCrop);
  }

  edgeResetBtn.disabled = exportOptions.edge === 0 && exportOptions.grow === 0 && exportOptions.defringe === 0;
  colorAdjustResetBtn.disabled =
    exportOptions.brightness === 0 && exportOptions.contrast === 0 && exportOptions.saturation === 0;

  brightnessSlider.value = String(exportOptions.brightness);
  contrastSlider.value = String(exportOptions.contrast);
  saturationSlider.value = String(exportOptions.saturation);
  outlineSlider.value = String(exportOptions.outline);
  outlineColor.value = exportOptions.outlineColor;
  flipHBtn.classList.toggle("active", exportOptions.flipH);
  flipVBtn.classList.toggle("active", exportOptions.flipV);

  if (typeof syncPresetActionButtons === "function") {
    syncPresetActionButtons();
  }

  const jpgNeedsColor = exportOptions.format === "jpg" && exportOptions.bgMode === "transparent";
  const needsImage = imageMode && !exportOptions.bgImagePath;
  const hint = jpgNeedsColor
    ? "JPG saves transparent areas as white."
    : needsImage
      ? "Choose a background image."
      : "";
  exportHint.classList.toggle("hidden", !hint);
  exportHint.textContent = hint;
  exportSettingsHint.classList.toggle("hidden", !jpgNeedsColor);
  exportSettingsHint.textContent = jpgNeedsColor
    ? "JPG saves transparent backgrounds as white."
    : "";

  // Single Style button: shows active preset name (max 15 chars) or "Style" for Default.
  const savedList = typeof loadPresets === "function" ? loadPresets() : [];
  const matchedPreset = activePresetName ? savedList.find((p) => p.name === activePresetName) : undefined;
  const isDefaultStyle = exportOptionsMatchPreset(exportOptions, defaultExportOptions());
  let buttonText = isDefaultStyle ? "Style" : "Style *";
  let styleTip = "";
  if (matchedPreset) {
    const modified = !exportOptionsMatchPreset(exportOptions, normalizeExportOptions(matchedPreset.options));
    const formatted = formatStyleButtonText(matchedPreset.name, modified);
    buttonText = formatted.text;
    if (formatted.truncated) styleTip = matchedPreset.name;
  }

  exportOptionsBtn.classList.toggle("has-style", !isDefaultStyle || !!matchedPreset);
  const label = exportOptionsBtn.querySelector<HTMLElement>(".export-preset-name");
  if (label) label.textContent = buttonText;
  setTip(exportOptionsBtn, styleTip);

  if (document.activeElement !== fileNameTemplate) fileNameTemplate.value = exportOptions.fileName;
  const fmtLabel = FORMAT_LABELS[exportOptions.format];
  if (typeof pcSourceLayerId !== "undefined" && pcSourceLayerId !== null) {
    exportBtn.textContent = "Save Copy";
  } else {
    exportBtn.textContent = `Save ${fmtLabel}`;
  }

  // Show the chosen background behind the result so it's visible before saving.
  const backdropImage = effectiveBackgroundImage();
  const preview = previewBackground();
  const layered = !!backdropImage || !!gradientCss;
  resultFrame.classList.toggle("checkerboard", !layered && preview === null);
  resultFrame.style.backgroundColor = layered ? "" : (preview ?? "");
  resultImg.style.backgroundImage = backdropImage ? `url("${convertFileSrc(backdropImage)}")` : (gradientCss ?? "");
  resultImg.style.backgroundSize = "cover";
  resultImg.style.backgroundPosition = "center";

  syncAllSliderFills();
}

function setColorFromHsv() {
  exportOptions.color = hsvToHex(hsv);
  exportOptions.bgMode = "color";
  saveExportOptions();
  updateExportUi(false);
}

function pickFromWheel(e: PointerEvent) {
  const rect = colorWheel.getBoundingClientRect();
  const radius = rect.width / 2;
  const dx = e.clientX - rect.left - radius;
  const dy = e.clientY - rect.top - radius;
  let h = (Math.atan2(dx, -dy) * 180) / Math.PI; // 0 at the top, clockwise
  if (h < 0) h += 360;
  hsv = { h, s: Math.min(1, Math.hypot(dx, dy) / radius), v: hsv.v };
  setColorFromHsv();
}

function setColorFromHex(hex: string) {
  hsv = hexToHsv(hex);
  exportOptions.color = hex;
  exportOptions.bgMode = "color";
  saveExportOptions();
  updateExportUi(false);
}

colorWheel.addEventListener("pointerdown", (e) => {
  colorWheel.setPointerCapture(e.pointerId);
  pickFromWheel(e);
});

colorWheel.addEventListener("pointermove", (e) => {
  if (colorWheel.hasPointerCapture(e.pointerId)) pickFromWheel(e);
});

valueSlider.addEventListener("input", () => {
  hsv = { ...hsv, v: Number(valueSlider.value) / 100 };
  setColorFromHsv();
});

// While typing, only a complete 6-digit value is applied, so a half-typed
// "#ff" doesn't flicker the preview. Short "#abc" forms are accepted on
// Enter or when the field loses focus.
hexInput.addEventListener("input", () => {
  const digits = hexInput.value.trim().replace(/^#/, "");
  if (digits.length !== 6) return;
  const hex = normalizeHex(digits);
  if (hex) setColorFromHex(hex);
});

hexInput.addEventListener("blur", () => {
  const hex = normalizeHex(hexInput.value);
  if (hex) setColorFromHex(hex);
  hexInput.value = exportOptions.color.toUpperCase();
});

hexInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") hexInput.blur();
});

colorSwatches.addEventListener("click", (e) => {
  const swatch = (e.target as HTMLElement).closest<HTMLButtonElement>(".color-swatch");
  const hex = normalizeHex(swatch?.dataset.color);
  if (hex) {
    setColorFromHex(hex);
    hexInput.value = hex.toUpperCase();
  }
});

formatToggle.addEventListener("click", (e) => {
  const btn = (e.target as HTMLElement).closest<HTMLButtonElement>(".theme-option");
  const format = btn?.dataset.format;
  if (format !== "png" && format !== "jpg" && format !== "webp") return;
  exportOptions.format = format;
  saveExportOptions();
  updateExportUi();
});

function onBgModeClick(e: Event) {
  const btn = (e.target as HTMLElement).closest<HTMLButtonElement>(".theme-option");
  const mode = btn?.dataset.bgMode;
  if (
    mode !== "transparent" &&
    mode !== "color" &&
    mode !== "image" &&
    mode !== "gradient" &&
    mode !== "blur"
  ) {
    return;
  }
  exportOptions.bgMode = mode;
  saveExportOptions();
  updateExportUi();
  // A blurred background is built by the backend, so the preview needs a refresh.
  scheduleResultPreview();
}

bgModeToggle.addEventListener("click", onBgModeClick);

chooseBgImageBtn.addEventListener("click", async () => {
  try {
    const selected = await open({
      multiple: false,
      title: "Choose a background picture",
      filters: [{ name: "Images", extensions: ["png", "jpg", "jpeg", "webp", "bmp", "gif"] }],
    });
    if (typeof selected !== "string") return;
    exportOptions.bgImagePath = selected;
    exportOptions.bgMode = "image";
    saveExportOptions();
    updateExportUi();
  } catch (err) {
    console.error("background image dialog failed:", err);
    showToast(readableError(err), true);
  }
});

// Edge softness. The slider only changes how the exported file is made; the
// Result pane shows the effect through a backend-built preview, requested
// after the slider pauses so dragging stays smooth on large images.
let edgeTimer: number | undefined;
let edgeRequestId = 0;

async function refreshResultPreview() {
  const path = currentResultPath;
  if (!path || touchupActive || eraseActive) return;

  const requestId = ++edgeRequestId;
  try {
    const shown = !hasResultEffects()
      ? path
      : await invoke<string>("preview_cutout", {
          resultPath: path,
          originalPath: currentBlurSourcePath(),
          ...effectParams(),
        });
    // A newer request or a different image has taken over since this started.
    if (requestId !== edgeRequestId || currentResultPath !== path) return;
    await showResultFile(shown);
    // Clears the temporary shift used while dragging the subject.
    applyZoom();
  } catch (err) {
    console.error("preview_edges failed:", err);
    showToast(readableError(err), true);
  }
}

function scheduleResultPreview() {
  window.clearTimeout(edgeTimer);
  edgeTimer = window.setTimeout(() => void refreshResultPreview(), 250);
}

edgeSlider.addEventListener("input", () => {
  exportOptions.edge = Number(edgeSlider.value);
  saveExportOptions();
  updateExportUi();
  scheduleResultPreview();
});

edgeResetBtn.addEventListener("click", () => {
  exportOptions.edge = 0;
  exportOptions.grow = 0;
  exportOptions.defringe = 0;
  edgeSlider.value = "0";
  growSlider.value = "0";
  defringeSlider.value = "0";
  saveExportOptions();
  updateExportUi();
  scheduleResultPreview();
});

shadowSlider.addEventListener("input", () => {
  exportOptions.shadow = Number(shadowSlider.value);
  saveExportOptions();
  updateExportUi();
  scheduleResultPreview();
});

shadowModeToggle.addEventListener("click", (e) => {
  const btn = (e.target as HTMLElement).closest<HTMLButtonElement>(".theme-option");
  if (!btn || btn.disabled) return;
  const mode = btn.dataset.shadowMode;
  if (mode !== "outer" && mode !== "inner") return;
  exportOptions.shadowMode = mode;
  saveExportOptions();
  updateExportUi();
  scheduleResultPreview();
});

function setShadowAngleFromPointer(clientX: number, clientY: number) {
  const rect = shadowAngleDial.getBoundingClientRect();
  const cx = rect.left + rect.width / 2;
  const cy = rect.top + rect.height / 2;
  let deg = (Math.atan2(clientY - cy, clientX - cx) * 180) / Math.PI;
  deg = ((deg % 360) + 360) % 360;
  // Magnetically snap within +/-10 degrees of the 8 compass ticks (45 deg steps).
  const nearest = Math.round(deg / 45) * 45;
  const diff = Math.abs(deg - nearest);
  const snapped = diff <= 10 ? nearest % 360 : Math.round(deg) % 360;
  if (snapped === exportOptions.shadowAngle) return;
  exportOptions.shadowAngle = snapped;
  renderShadowDial();
  saveExportOptions();
  scheduleResultPreview();
}

let draggingShadowDial = false;
shadowAngleDial.addEventListener("pointerdown", (e) => {
  if (shadowAngleDial.disabled || e.button !== 0) return;
  e.preventDefault();
  draggingShadowDial = true;
  shadowAngleDial.setPointerCapture(e.pointerId);
  setShadowAngleFromPointer(e.clientX, e.clientY);
});
shadowAngleDial.addEventListener("pointermove", (e) => {
  if (!draggingShadowDial) return;
  setShadowAngleFromPointer(e.clientX, e.clientY);
});
function endShadowDialDrag() {
  draggingShadowDial = false;
}
shadowAngleDial.addEventListener("pointerup", endShadowDialDrag);
shadowAngleDial.addEventListener("pointercancel", endShadowDialDrag);
shadowAngleDial.addEventListener("dblclick", () => {
  if (shadowAngleDial.disabled) return;
  exportOptions.shadowAngle = 90;
  renderShadowDial();
  saveExportOptions();
  scheduleResultPreview();
});

growSlider.addEventListener("input", () => {
  exportOptions.grow = Number(growSlider.value);
  saveExportOptions();
  updateExportUi();
  scheduleResultPreview();
});

defringeSlider.addEventListener("input", () => {
  exportOptions.defringe = Number(defringeSlider.value);
  saveExportOptions();
  updateExportUi();
  scheduleResultPreview();
});

autoCropToggle.addEventListener("click", (e) => {
  const btn = (e.target as HTMLElement).closest<HTMLButtonElement>(".theme-option");
  if (!btn) return;
  exportOptions.autoCrop = btn.dataset.autocrop === "on";
  saveExportOptions();
  updateExportUi();
  scheduleResultPreview();
});

// ---------- More look controls ----------
// Backgrounds (gradient, blur), sticker outline, color adjust, flip/rotate,
// custom size, presets, the eyedropper, before/after compare, custom models.

function clampInt(v: unknown, min: number, max: number, fallback: number): number {
  return typeof v === "number" && Number.isFinite(v) ? Math.max(min, Math.min(max, Math.round(v))) : fallback;
}

gradientFrom.addEventListener("input", () => {
  exportOptions.gradientFrom = normalizeHex(gradientFrom.value) ?? exportOptions.gradientFrom;
  saveExportOptions();
  updateExportUi();
});

gradientTo.addEventListener("input", () => {
  exportOptions.gradientTo = normalizeHex(gradientTo.value) ?? exportOptions.gradientTo;
  saveExportOptions();
  updateExportUi();
});

gradientAngle.addEventListener("input", () => {
  exportOptions.gradientAngle = Number(gradientAngle.value);
  saveExportOptions();
  updateExportUi();
});

blurSlider.addEventListener("input", () => {
  exportOptions.blurBg = Number(blurSlider.value);
  saveExportOptions();
  updateExportUi();
  scheduleResultPreview();
});

outlineSlider.addEventListener("input", () => {
  exportOptions.outline = Number(outlineSlider.value);
  saveExportOptions();
  updateExportUi();
  scheduleResultPreview();
});

outlineColor.addEventListener("input", () => {
  exportOptions.outlineColor = normalizeHex(outlineColor.value) ?? exportOptions.outlineColor;
  saveExportOptions();
  updateExportUi();
  scheduleResultPreview();
});

for (const [slider, key] of [
  [brightnessSlider, "brightness"],
  [contrastSlider, "contrast"],
  [saturationSlider, "saturation"],
] as const) {
  slider.addEventListener("input", () => {
    exportOptions[key] = Number(slider.value);
    saveExportOptions();
    updateExportUi();
    scheduleResultPreview();
  });
}

colorAdjustResetBtn.addEventListener("click", () => {
  exportOptions.brightness = 0;
  exportOptions.contrast = 0;
  exportOptions.saturation = 0;
  saveExportOptions();
  updateExportUi();
  scheduleResultPreview();
});

flipHBtn.addEventListener("click", () => {
  if (flipHBtn.disabled) return;
  exportOptions.flipH = !exportOptions.flipH;
  saveExportOptions();
  updateExportUi();
  scheduleResultPreview();
  commitWorkspaceSnapshot("Flip horizontally");
});

flipVBtn.addEventListener("click", () => {
  if (flipVBtn.disabled) return;
  exportOptions.flipV = !exportOptions.flipV;
  saveExportOptions();
  updateExportUi();
  scheduleResultPreview();
  commitWorkspaceSnapshot("Flip vertically");
});

// Eyedropper: pick a background color from anywhere on screen.
// Only shown where the WebView supports it.
if (!("EyeDropper" in window)) eyedropperBtn.classList.add("hidden");
eyedropperBtn.addEventListener("click", async () => {
  try {
    const result = await new (window as any).EyeDropper().open();
    const hex = normalizeHex(result?.sRGBHex);
    if (hex) {
      setColorFromHex(hex);
      hexInput.value = hex.toUpperCase();
    }
  } catch {
    // cancelled with Esc
  }
});

// ----- Saved Style presets (Background + Edges & Effects) -----

const PRESETS_STORAGE_KEY = "cutout-presets";

interface Preset {
  name: string;
  options: ExportOptions;
}

function loadPresets(): Preset[] {
  try {
    const raw = window.localStorage.getItem(PRESETS_STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed)
      ? parsed.filter((p) => p && typeof p.name === "string" && p.options && typeof p.options === "object")
      : [];
  } catch {
    return [];
  }
}

function storePresets(list: Preset[]) {
  try {
    window.localStorage.setItem(PRESETS_STORAGE_KEY, JSON.stringify(list));
  } catch (err) {
    console.warn("couldn't save presets:", err);
  }
}

function renderPresetSelect(selectedName = activePresetName ?? "") {
  const list = loadPresets();
  presetSelect.innerHTML = "";
  const first = document.createElement("option");
  first.value = "";
  first.textContent = "Default";
  presetSelect.appendChild(first);
  for (const p of list) {
    const opt = document.createElement("option");
    opt.value = p.name;
    opt.textContent = p.name;
    presetSelect.appendChild(opt);
  }
  presetSelect.value = list.some((p) => p.name === selectedName) ? selectedName : "";
}

function applyDefaultPreset(recordHistory = false) {
  const changed =
    activePresetName !== null || !exportOptionsMatchPreset(exportOptions, defaultExportOptions());
  Object.assign(exportOptions, pickStyleFields(defaultExportOptions()));
  setActivePresetName(null);
  hsv = hexToHsv(exportOptions.color);
  saveExportOptions();
  renderPresetSelect("");
  updateExportUi();
  scheduleResultPreview();
  if (recordHistory && changed) commitWorkspaceSnapshot("Style: Default");
}

function syncPresetActionButtons() {
  const name = presetName.value.trim();
  presetSaveBtn.disabled = !name || name.toLowerCase() === "default";
  presetDeleteBtn.disabled = !presetSelect.value;
}

function applyPreset(preset: Preset, recordHistory = false) {
  const normalized = normalizeExportOptions(preset.options);
  const changed =
    activePresetName !== preset.name || !exportOptionsMatchPreset(exportOptions, normalized);
  Object.assign(exportOptions, pickStyleFields(normalized));
  setActivePresetName(preset.name);
  hsv = hexToHsv(exportOptions.color);
  saveExportOptions();
  renderPresetSelect(preset.name);
  updateExportUi();
  scheduleResultPreview();
  if (recordHistory && changed) commitWorkspaceSnapshot(`Style: ${preset.name}`);
}

function closeAllPresetDropups() {
  presetDropup.classList.add("hidden");
  exportOptionsBtn.setAttribute("aria-expanded", "false");
}

function renderPresetDropup(menu: HTMLElement) {
  menu.innerHTML = "";
  const list = loadPresets();
  const isDefaultActive = !activePresetName && exportOptionsMatchPreset(exportOptions, defaultExportOptions());

  const defBtn = document.createElement("button");
  defBtn.type = "button";
  defBtn.className = `preset-dropup-item${isDefaultActive ? " active" : ""}`;
  defBtn.role = "menuitem";
  defBtn.textContent = "Default";
  defBtn.addEventListener("click", () => {
    applyDefaultPreset(true);
    closeAllPresetDropups();
  });
  menu.appendChild(defBtn);

  if (list.length > 0) {
    const div1 = document.createElement("div");
    div1.className = "preset-dropup-divider";
    menu.appendChild(div1);

    for (const p of list) {
      const btn = document.createElement("button");
      btn.type = "button";
      const isActive = activePresetName === p.name && exportOptionsMatchPreset(exportOptions, normalizeExportOptions(p.options));
      btn.className = `preset-dropup-item${isActive ? " active" : ""}`;
      btn.role = "menuitem";
      btn.textContent = p.name;
      btn.addEventListener("click", () => {
        applyPreset(p, true);
        closeAllPresetDropups();
      });
      menu.appendChild(btn);
    }
  }

  const div2 = document.createElement("div");
  div2.className = "preset-dropup-divider";
  menu.appendChild(div2);

  const editBtn = document.createElement("button");
  editBtn.type = "button";
  editBtn.className = "preset-dropup-item preset-dropup-action";
  editBtn.role = "menuitem";
  editBtn.textContent = "Edit Style\u2026";
  editBtn.addEventListener("click", () => {
    closeAllPresetDropups();
    openExportModal("background");
  });
  menu.appendChild(editBtn);
}

exportOptionsBtn.addEventListener("click", (e) => {
  e.stopPropagation();
  if (exportOptionsBtn.disabled) return;
  if (!exportOverlay.classList.contains("hidden")) {
    applyExportModal();
    return;
  }
  const opening = presetDropup.classList.contains("hidden");
  closeAllPresetDropups();
  if (opening) {
    renderPresetDropup(presetDropup);
    presetDropup.classList.remove("hidden");
    exportOptionsBtn.setAttribute("aria-expanded", "true");
  }
});

document.addEventListener("click", (e) => {
  const target = e.target as HTMLElement | null;
  if (!target?.closest(".preset-split")) {
    closeAllPresetDropups();
  }
});

presetName.addEventListener("input", syncPresetActionButtons);

presetSelect.addEventListener("change", () => {
  syncPresetActionButtons();
  if (!presetSelect.value) {
    applyDefaultPreset(false);
    return;
  }
  const preset = loadPresets().find((p) => p.name === presetSelect.value);
  if (preset) applyPreset(preset, false);
});

presetSaveBtn.addEventListener("click", () => {
  const name = presetName.value.trim().slice(0, STYLE_NAME_MAX_CHARS);
  if (!name) {
    showToast("Type a style name first.", true);
    return;
  }
  if (name.toLowerCase() === "default") {
    showToast("\"Default\" is reserved.", true);
    return;
  }
  const list = loadPresets().filter((p) => p.name.toLowerCase() !== name.toLowerCase());
  const toSave: ExportOptions = { ...defaultExportOptions(), ...pickStyleFields(exportOptions) };
  list.push({ name, options: JSON.parse(JSON.stringify(toSave)) });
  storePresets(list);
  setActivePresetName(name);
  renderPresetSelect(name);
  presetName.value = "";
  updateExportUi();
  showToast(`Saved "${name}".`);
});

presetDeleteBtn.addEventListener("click", () => {
  const name = presetSelect.value;
  if (!name) {
    showToast("Choose a style to delete.", true);
    return;
  }
  storePresets(loadPresets().filter((p) => p.name !== name));
  if (activePresetName === name) setActivePresetName(null);
  renderPresetSelect("");
  updateExportUi();
  showToast(`Deleted "${name}".`);
});

customOnnxToggleBtn.addEventListener("click", () => {
  const opening = customOnnxForm.classList.contains("hidden");
  customOnnxForm.classList.toggle("hidden", !opening);
  customOnnxToggleBtn.textContent = opening ? "Hide" : "Import .onnx\u2026";
});

// ----- Custom models: import your own ONNX model and describe it -----

interface CustomModelInfo {
  id: string;
  name: string;
  description: string;
  file: string;
  kind: string;
  inputSize: number;
}

const MODEL_KIND_DEFAULT_SIZE: Record<string, number> = { standard: 1024, isnet: 1024, u2net: 320 };
let pendingModelFile: string | null = null;
let addingModelBusy = false;

function syncAddModelButton() {
  addModelBtn.disabled = addingModelBusy || !pendingModelFile || !addModelName.value.trim();
}
syncAddModelButton();

addModelName.addEventListener("input", syncAddModelButton);

addModelKind.addEventListener("change", () => {
  addModelSize.value = String(MODEL_KIND_DEFAULT_SIZE[addModelKind.value] ?? 1024);
});

addModelChooseBtn.addEventListener("click", async () => {
  try {
    const selected = await open({
      multiple: false,
      title: "Choose an ONNX model file",
      filters: [{ name: "ONNX model", extensions: ["onnx"] }],
    });
    if (typeof selected !== "string") return;
    pendingModelFile = selected;
    addModelFile.textContent = fileNameOf(selected);
    if (!addModelName.value.trim()) {
      addModelName.value = fileNameOf(selected).replace(/\.onnx$/i, "");
    }
    syncAddModelButton();
  } catch (err) {
    console.error("model file dialog failed:", err);
    showToast(readableError(err), true);
  }
});

async function refreshCustomModels() {
  let list: CustomModelInfo[] = [];
  try {
    list = await invoke<CustomModelInfo[]>("list_custom_models");
  } catch (err) {
    console.warn("list_custom_models failed:", err);
  }

  customModelList.innerHTML = "";
  for (const m of list) {
    const row = document.createElement("div");
    row.className = "custom-model-row";

    const label = document.createElement("span");
    label.className = "custom-model-name";
    label.textContent = m.name;
    label.title = m.description || m.name;

    const remove = document.createElement("button");
    remove.className = "btn btn-cancel btn-small";
    remove.textContent = "Remove";
    remove.addEventListener("click", async () => {
      try {
        await invoke("delete_custom_model", { id: m.id });
        await refreshCustomModels();
        await initModelPicker();
      } catch (err) {
        console.error("delete_custom_model failed:", err);
        showToast(readableError(err), true);
      }
    });

    row.append(label, remove);
    customModelList.appendChild(row);
  }
}

addModelBtn.addEventListener("click", async () => {
  if (!pendingModelFile) {
    showToast("Choose a .onnx file first.", true);
    return;
  }
  const name = addModelName.value.trim();
  if (!name) {
    showToast("Give the model a name.", true);
    return;
  }
  const inputSize = Math.round(Number(addModelSize.value));
  if (!Number.isFinite(inputSize) || inputSize < 64 || inputSize > 4096) {
    showToast("The input size must be between 64 and 4096.", true);
    return;
  }

  addingModelBusy = true;
  syncAddModelButton();
  addModelBtn.textContent = "Adding\u2026";
  try {
    await invoke("import_custom_model", {
      sourcePath: pendingModelFile,
      name,
      description: addModelDesc.value.trim(),
      kind: addModelKind.value,
      inputSize,
    });
    pendingModelFile = null;
    addModelFile.textContent = "No file chosen";
    addModelName.value = "";
    addModelDesc.value = "";
    showToast(`Added "${name}" to the model list.`);
    await refreshCustomModels();
    await initModelPicker();
  } catch (err) {
    console.error("import_custom_model failed:", err);
    showToast(readableError(err), true);
  } finally {
    addingModelBusy = false;
    addModelBtn.textContent = "Add Model";
    syncAddModelButton();
  }
});

// Prevent browser native drag-ghost on the Result preview image.
resultImg.addEventListener("dragstart", (e) => e.preventDefault());

type ExportTab = "background" | "effects";
let exportSnapshot: { options: ExportOptions; presetName: string | null } | null = null;

function setExportTab(tab: ExportTab) {
  for (const btn of exportTabs.querySelectorAll<HTMLButtonElement>(".settings-tab")) {
    const active = btn.dataset.exportTab === tab;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-selected", active ? "true" : "false");
  }
  for (const pane of exportPopover.querySelectorAll<HTMLElement>(".settings-tab-pane")) {
    pane.classList.toggle("active", pane.dataset.exportPane === tab);
  }
  if (tab === "background" && exportOptions.bgMode === "color") {
    // Re-center color wheel thumb now that the Background tab is laid out and visible.
    requestAnimationFrame(() => renderColorPicker(false));
  }
}

function openExportModal(tab?: ExportTab) {
  if (!currentResultPath) return;
  closeAllPresetDropups();
  if (exportOverlay.classList.contains("hidden")) {
    exportSnapshot = {
      options: JSON.parse(JSON.stringify(exportOptions)),
      presetName: activePresetName,
    };
  }
  if (tab) setExportTab(tab);
  exportOverlay.classList.add("docked-left");
  exportOverlay.classList.remove("hidden");
  renderPresetSelect(activePresetName ?? "");
  updateExportUi();
  syncUndoRedoButtons();
  if (exportOptions.bgMode === "color") {
    requestAnimationFrame(() => renderColorPicker(false));
  }
}

function closeExportModal() {
  window.clearTimeout(edgeTimer);
  exportSnapshot = null;
  exportOverlay.classList.add("hidden");
  syncUndoRedoButtons();
}

function applyExportModal() {
  const prev = exportSnapshot;
  exportSnapshot = null;
  saveExportOptions();
  updateExportUi();
  exportOverlay.classList.add("hidden");
  if (
    prev &&
    (!exportOptionsMatchPreset(prev.options, exportOptions) || prev.presetName !== activePresetName)
  ) {
    commitWorkspaceSnapshot(activePresetName ? `Style: ${activePresetName}` : "Style");
  }
  syncUndoRedoButtons();
}

function cancelExportModal() {
  window.clearTimeout(edgeTimer);
  if (exportSnapshot) {
    Object.assign(exportOptions, pickStyleFields(exportSnapshot.options));
    setActivePresetName(exportSnapshot.presetName);
    hsv = hexToHsv(exportOptions.color);
    exportSnapshot = null;
    saveExportOptions();
    renderPresetSelect(activePresetName ?? "");
    updateExportUi();
    void refreshResultPreview();
  }
  exportOverlay.classList.add("hidden");
  syncUndoRedoButtons();
}

for (const tabBtn of exportTabs.querySelectorAll<HTMLButtonElement>(".settings-tab")) {
  tabBtn.addEventListener("click", () => {
    const tab = tabBtn.dataset.exportTab as ExportTab | undefined;
    if (tab) setExportTab(tab);
  });
}

exportCancelBtn.addEventListener("click", cancelExportModal);
exportApplyBtn.addEventListener("click", applyExportModal);

// ---------- Unified Undo / Redo (full scope outside paint tools; scoped while painting) ----------

const MAX_HISTORY_STEPS = 50;

interface WorkspaceSnapshot {
  label: string;
  sourceRgbPath: string;
  resultPath: string | null;
  hasCutoutResult: boolean;
  style: Partial<ExportOptions>;
  presetName: string | null;
  flipH: boolean;
  flipV: boolean;
}

let workspaceHistory: WorkspaceSnapshot[] = [];
let historyIndex = -1;
/** While Refine Cutout or Erase Object is open, Undo cannot cross below this index until closed. */
let historyFloor = 0;
let historyBusy = false;

function captureWorkspaceSnapshot(label: string): WorkspaceSnapshot {
  return {
    label,
    sourceRgbPath: currentSourceRgbPath ?? currentImagePath ?? "",
    resultPath: currentResultPath,
    hasCutoutResult,
    style: JSON.parse(JSON.stringify(pickStyleFields(exportOptions))),
    presetName: activePresetName,
    flipH: exportOptions.flipH,
    flipV: exportOptions.flipV,
  };
}

function clearWorkspaceHistory() {
  workspaceHistory = [];
  historyIndex = -1;
  historyFloor = 0;
  syncUndoRedoButtons();
}

function initWorkspaceHistory(imagePath: string) {
  currentSourceRgbPath = imagePath;
  workspaceHistory = [captureWorkspaceSnapshot("Initial")];
  historyIndex = 0;
  historyFloor = 0;
  syncUndoRedoButtons();
}

function commitWorkspaceSnapshot(label: string) {
  if (!currentImagePath) return;
  if (historyIndex < workspaceHistory.length - 1) {
    workspaceHistory = workspaceHistory.slice(0, historyIndex + 1);
  }
  workspaceHistory.push(captureWorkspaceSnapshot(label));
  if (workspaceHistory.length > MAX_HISTORY_STEPS) {
    const overflow = workspaceHistory.length - MAX_HISTORY_STEPS;
    workspaceHistory = workspaceHistory.slice(overflow);
    historyFloor = Math.max(0, historyFloor - overflow);
  }
  historyIndex = workspaceHistory.length - 1;
  syncUndoRedoButtons();
}

function canUseHistoryNow(): boolean {
  if (typeof videoMode !== "undefined" && videoMode) {
    if (isProcessing || videoPreviewBusy) return false;
    if (!settingsOverlay.classList.contains("hidden")) return false;
    if (!welcomeOverlay.classList.contains("hidden")) return false;
    if (!replaceConfirmOverlay.classList.contains("hidden")) return false;
    return true;
  }
  if (!currentImagePath || historyIndex < 0 || historyBusy || isProcessing || touchupBusy || eraseBusy) {
    return false;
  }
  if (!exportOverlay.classList.contains("hidden")) return false;
  if (!settingsOverlay.classList.contains("hidden")) return false;
  if (!welcomeOverlay.classList.contains("hidden")) return false;
  if (!replaceConfirmOverlay.classList.contains("hidden")) return false;
  return true;
}

function syncUndoRedoButtons() {
  if (typeof undoBtn === "undefined" || typeof redoBtn === "undefined") return;
  const ready = canUseHistoryNow();
  let canUndo = false;
  let canRedo = false;
  let undoLabel = "";
  let redoLabel = "";

  if (ready) {
    if (typeof videoMode !== "undefined" && videoMode) {
      if (videoPointHistoryIndex > 0) {
        canUndo = true;
        undoLabel = "Undo subject click (Ctrl+Z)";
      }
      if (videoPointHistoryIndex < videoPointHistory.length - 1) {
        canRedo = true;
        redoLabel = "Redo subject click (Ctrl+Y)";
      }
    } else if (touchupActive) {
      if (refineStrokes.length > 0) {
        canUndo = true;
        undoLabel = "Undo stroke (Ctrl+Z)";
      } else if (historyIndex > historyFloor) {
        canUndo = true;
        undoLabel = `Undo ${workspaceHistory[historyIndex].label} (Ctrl+Z)`;
      }
      if (refineUndoneStrokes.length > 0) {
        canRedo = true;
        redoLabel = "Redo stroke (Ctrl+Y)";
      } else if (refineStrokes.length === 0 && historyIndex < workspaceHistory.length - 1) {
        canRedo = true;
        redoLabel = `Redo ${workspaceHistory[historyIndex + 1].label} (Ctrl+Y)`;
      }
    } else if (eraseActive) {
      if (erasePending.length > 0) {
        canUndo = true;
        undoLabel = "Undo stroke (Ctrl+Z)";
      } else if (historyIndex > historyFloor) {
        canUndo = true;
        undoLabel = `Undo ${workspaceHistory[historyIndex].label} (Ctrl+Z)`;
      }
      if (eraseUndoneStrokes.length > 0) {
        canRedo = true;
        redoLabel = "Redo stroke (Ctrl+Y)";
      } else if (erasePending.length === 0 && historyIndex < workspaceHistory.length - 1) {
        canRedo = true;
        redoLabel = `Redo ${workspaceHistory[historyIndex + 1].label} (Ctrl+Y)`;
      }
    } else {
      if (historyIndex > 0) {
        canUndo = true;
        undoLabel = `Undo ${workspaceHistory[historyIndex].label} (Ctrl+Z)`;
      }
      if (historyIndex < workspaceHistory.length - 1) {
        canRedo = true;
        redoLabel = `Redo ${workspaceHistory[historyIndex + 1].label} (Ctrl+Y)`;
      }
    }
  }

  undoBtn.disabled = !canUndo;
  redoBtn.disabled = !canRedo;
  setTip(undoBtn, canUndo ? undoLabel : "");
  setTip(redoBtn, canRedo ? redoLabel : "");
}

async function restoreWorkspaceSnapshot(snap: WorkspaceSnapshot) {
  currentSourceRgbPath = snap.sourceRgbPath || currentImagePath;
  currentResultPath = snap.resultPath;
  hasCutoutResult = snap.hasCutoutResult;

  Object.assign(exportOptions, pickStyleFields({ ...defaultExportOptions(), ...snap.style }));
  exportOptions.flipH = snap.flipH;
  exportOptions.flipV = snap.flipV;
  setActivePresetName(snap.presetName);
  hsv = hexToHsv(exportOptions.color);
  saveExportOptions();
  renderPresetSelect(activePresetName ?? "");

  if (currentResultPath) {
    resultImg.classList.remove("hidden");
    resultPlaceholder.classList.add("hidden");
    if (touchupActive || eraseActive) {
      // Paint tools work on the raw un-transformed result so coordinates stay 1:1.
      await showResultFile(currentResultPath);
    } else if (hasResultEffects()) {
      await refreshResultPreview();
    } else {
      await showResultFile(currentResultPath);
    }
    setResultActionsEnabled(true);
  } else {
    resultImg.src = "";
    resultImg.classList.add("hidden");
    resultPlaceholder.classList.remove("hidden");
    setResultActionsEnabled(false);
  }

  if (touchupActive) {
    positionTouchupCanvas();
    updateRefineButtons();
  }
  if (eraseActive) {
    if (hasCutoutResult && currentResultPath) {
      eraseResultCanvas.classList.remove("hidden");
      resultFrame.classList.add("paint-active");
      resultModePill.textContent = "Paint to Erase";
      resultModePill.classList.remove("hidden");
    } else {
      eraseResultCanvas.classList.add("hidden");
      resultFrame.classList.remove("paint-active");
      resultModePill.classList.add("hidden");
    }
    positionEraseCanvas();
    updateEraseButtons();
  }
  updateExportUi();
  syncUndoRedoButtons();
}

async function performUndo() {
  if (!canUseHistoryNow()) return;

  if (typeof videoMode !== "undefined" && videoMode) {
    await undoVideoPoints();
    return;
  }

  if (touchupActive) {
    if (refineStrokes.length > 0) {
      refineUndoneStrokes.push(refineStrokes.pop()!);
      redrawRefineOverlay();
      updateRefineButtons();
      syncUndoRedoButtons();
      return;
    }
    if (historyIndex <= historyFloor) return;
    refineUndoneStrokes = [];
  } else if (eraseActive) {
    if (erasePending.length > 0) {
      eraseUndoneStrokes.push(erasePending.pop()!);
      redrawEraseOverlay();
      updateEraseButtons();
      syncUndoRedoButtons();
      return;
    }
    if (historyIndex <= historyFloor) return;
    eraseUndoneStrokes = [];
  } else {
    if (historyIndex <= 0) return;
  }

  historyBusy = true;
  syncUndoRedoButtons();
  try {
    const undoneLabel = workspaceHistory[historyIndex].label;
    historyIndex -= 1;
    await restoreWorkspaceSnapshot(workspaceHistory[historyIndex]);
    setStatus(`Undid ${undoneLabel}.`);
  } catch (err) {
    console.error("undo failed:", err);
    showToast(readableError(err), true);
  } finally {
    historyBusy = false;
    syncUndoRedoButtons();
  }
}

async function performRedo() {
  if (!canUseHistoryNow()) return;

  if (typeof videoMode !== "undefined" && videoMode) {
    await redoVideoPoints();
    return;
  }

  if (touchupActive) {
    if (refineUndoneStrokes.length > 0) {
      refineStrokes.push(refineUndoneStrokes.pop()!);
      redrawRefineOverlay();
      updateRefineButtons();
      syncUndoRedoButtons();
      return;
    }
    if (refineStrokes.length > 0 || historyIndex >= workspaceHistory.length - 1) return;
  } else if (eraseActive) {
    if (eraseUndoneStrokes.length > 0) {
      erasePending.push(eraseUndoneStrokes.pop()!);
      redrawEraseOverlay();
      updateEraseButtons();
      syncUndoRedoButtons();
      return;
    }
    if (erasePending.length > 0 || historyIndex >= workspaceHistory.length - 1) return;
  } else {
    if (historyIndex >= workspaceHistory.length - 1) return;
  }

  historyBusy = true;
  syncUndoRedoButtons();
  try {
    historyIndex += 1;
    const redoneLabel = workspaceHistory[historyIndex].label;
    await restoreWorkspaceSnapshot(workspaceHistory[historyIndex]);
    setStatus(`Redid ${redoneLabel}.`);
  } catch (err) {
    console.error("redo failed:", err);
    showToast(readableError(err), true);
  } finally {
    historyBusy = false;
    syncUndoRedoButtons();
  }
}

undoBtn.addEventListener("click", () => void performUndo());
redoBtn.addEventListener("click", () => void performRedo());

window.addEventListener("keydown", (e) => {
  if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
  const target = e.target as HTMLElement | null;
  if (
    target &&
    (target.tagName === "TEXTAREA" ||
      target.tagName === "SELECT" ||
      (target.tagName === "INPUT" && (target as HTMLInputElement).type !== "range"))
  ) {
    return;
  }
  const key = e.key.toLowerCase();
  if (key === "z") {
    if (!canUseHistoryNow()) return;
    e.preventDefault();
    if (e.shiftKey) void performRedo();
    else void performUndo();
  } else if (key === "y") {
    if (!canUseHistoryNow()) return;
    e.preventDefault();
    void performRedo();
  }
});

// ---------- Refine Cutout (Dual-pane Keep / Drop) ----------

interface RefineStroke {
  radius: number;
  keep: boolean;
  points: [number, number][];
}

interface RefineCutoutResult {
  resultPath: string;
  elapsedMs: number;
  engine?: string;
}

let touchupActive = false;
let touchupBusy = false; // true while the backend is re-evaluating
let refineStrokes: RefineStroke[] = [];
let refineUndoneStrokes: RefineStroke[] = [];
let activeRefineStroke: RefineStroke | null = null;
// Offscreen buffer where strokes are painted 100% opaque in chronological order so newer opposing
// strokes cleanly overwrite older ones without alpha muddying, then blitted onto both panes.
const refineCompositeCanvas = document.createElement("canvas");

/** Enables or disables everything that needs a finished result. Disabling also closes Refine Cutout if active. */
function setResultActionsEnabled(enabled: boolean) {
  const canTransform = enabled && !touchupActive && !eraseActive;
  exportBtn.disabled = !enabled;
  copyBtn.disabled = !enabled;
  exportOptionsBtn.disabled = !enabled;
  touchupBtn.disabled = !enabled || !hasCutoutResult;
  flipHBtn.disabled = !canTransform;
  flipVBtn.disabled = !canTransform;

  // Step Remove Background down from primary blue once a cutout exists so Save PNG / Apply as Cutout leads the eye.
  const hasCutout = enabled && hasCutoutResult;
  removeBgBtn.classList.toggle("btn-primary", !hasCutout);
  removeBgBtn.classList.toggle("btn-secondary", hasCutout);

  if (typeof updateExportUi === "function") updateExportUi();
  if (typeof syncPhotoCraftApplyButtons === "function") {
    syncPhotoCraftApplyButtons(enabled);
  }
  if (!enabled) {
    closeExportModal();
    closeAllPresetDropups();
    if (touchupActive) endTouchup();
  }
}

/** Shows a result file in the Result pane and resolves once it has loaded. */
function showResultFile(path: string): Promise<void> {
  return new Promise((resolve) => {
    resultImg.onload = () => {
      resultImg.onload = null;
      resolve();
    };
    resultImg.onerror = () => {
      resultImg.onerror = null;
      resolve();
    };
    const src = convertFileSrc(path);
    resultImg.src = src.startsWith("data:") ? src : `${src}?t=${Date.now()}`;
  });
}

function updateBrushCursorSize() {
  const diameter = Number(brushSize.value);
  brushCursor.style.width = `${diameter}px`;
  brushCursor.style.height = `${diameter}px`;
  brushSizeVal.textContent = `${diameter}px`;
  updateSliderFill(brushSize);
}

function updateRefineButtons() {
  const hasHighlights = refineStrokes.length > 0 || !!activeRefineStroke;
  refineApplyBtn.disabled = touchupBusy || !hasHighlights;
  refineClearBtn.disabled = touchupBusy || !hasHighlights;
  syncUndoRedoButtons();
}

function fitCanvasToImage(canvas: HTMLCanvasElement, img: HTMLImageElement) {
  canvas.style.left = `${img.offsetLeft}px`;
  canvas.style.top = `${img.offsetTop}px`;
  canvas.style.width = `${img.offsetWidth}px`;
  canvas.style.height = `${img.offsetHeight}px`;
  canvas.width = Math.max(1, img.offsetWidth);
  canvas.height = Math.max(1, img.offsetHeight);
}

/** Lays the Keep and Drop overlay canvases exactly over Original and Result. Zoom and pan are CSS transforms applied to all of them. */
function positionTouchupCanvas() {
  fitCanvasToImage(refineCanvas, originalImg);
  fitCanvasToImage(refineDropCanvas, resultImg);
  redrawRefineOverlay();
}

function redrawRefineOverlay() {
  const keepCtx = refineCanvas.getContext("2d");
  const dropCtx = refineDropCanvas.getContext("2d");
  if (keepCtx) keepCtx.clearRect(0, 0, refineCanvas.width, refineCanvas.height);
  if (dropCtx) dropCtx.clearRect(0, 0, refineDropCanvas.width, refineDropCanvas.height);

  const strokes = activeRefineStroke ? [...refineStrokes, activeRefineStroke] : refineStrokes;
  if (strokes.length === 0) return;

  const compW = Math.max(1, refineCanvas.width, refineDropCanvas.width);
  const compH = Math.max(1, refineCanvas.height, refineDropCanvas.height);
  if (refineCompositeCanvas.width !== compW || refineCompositeCanvas.height !== compH) {
    refineCompositeCanvas.width = compW;
    refineCompositeCanvas.height = compH;
  }
  const compCtx = refineCompositeCanvas.getContext("2d");
  if (!compCtx) return;

  const imgW = currentImageWidth || originalImg.naturalWidth || 1;
  const imgH = currentImageHeight || originalImg.naturalHeight || 1;
  const sx = compW / imgW;
  const sy = compH / imgH;
  const radiusScale = (sx + sy) / 2;

  compCtx.clearRect(0, 0, compW, compH);
  compCtx.lineCap = "round";
  compCtx.lineJoin = "round";

  for (const stroke of strokes) {
    if (stroke.points.length === 0) continue;
    const color = stroke.keep ? "#34c759" : "#ff3b30";
    const width = Math.max(1, stroke.radius * 2 * radiusScale);
    compCtx.strokeStyle = color;
    compCtx.fillStyle = color;
    compCtx.lineWidth = width;
    if (stroke.points.length === 1) {
      compCtx.beginPath();
      compCtx.arc(stroke.points[0][0] * sx, stroke.points[0][1] * sy, width / 2, 0, Math.PI * 2);
      compCtx.fill();
    } else {
      compCtx.beginPath();
      compCtx.moveTo(stroke.points[0][0] * sx, stroke.points[0][1] * sy);
      for (let i = 1; i < stroke.points.length; i++) {
        compCtx.lineTo(stroke.points[i][0] * sx, stroke.points[i][1] * sy);
      }
      compCtx.stroke();
    }
  }

  for (const [ctx, canvas] of [
    [keepCtx, refineCanvas],
    [dropCtx, refineDropCanvas],
  ] as const) {
    if (!ctx) continue;
    ctx.save();
    ctx.globalAlpha = 0.48;
    ctx.drawImage(refineCompositeCanvas, 0, 0, canvas.width, canvas.height);
    ctx.restore();
  }
}

function clearRefineHighlights() {
  refineStrokes = [];
  refineUndoneStrokes = [];
  activeRefineStroke = null;
  redrawRefineOverlay();
  updateRefineButtons();
}

async function startTouchup() {
  if (!currentResultPath || !hasCutoutResult || isProcessing || touchupActive) return;

  touchupActive = true;
  historyFloor = Math.max(0, historyIndex);
  refineStrokes = [];
  refineUndoneStrokes = [];
  activeRefineStroke = null;

  closeExportModal();
  closeAllPresetDropups();
  workspace.classList.add("refining");
  originalFrame.classList.add("paint-keep");
  resultFrame.classList.add("paint-drop");
  originalModePill.textContent = "Paint to Keep";
  originalModePill.classList.add("mode-keep");
  originalModePill.classList.remove("hidden");
  resultModePill.textContent = "Paint to Drop";
  resultModePill.classList.add("mode-drop");
  resultModePill.classList.remove("hidden");
  touchupBar.classList.remove("hidden");
  refineCanvas.classList.remove("hidden");
  refineDropCanvas.classList.remove("hidden");
  touchupBtn.classList.add("active-tool");
  flipHBtn.disabled = true;
  flipVBtn.disabled = true;

  // Show the raw result (without export effects) while refining so edges match the real cutout.
  await showResultFile(currentResultPath);
  positionTouchupCanvas();
  updateBrushCursorSize();
  updateRefineButtons();
  setStatus("");
}

/** Leaves Refine Cutout mode right away and clears un-evaluated highlights. */
function endTouchup() {
  touchupActive = false;
  historyFloor = 0;
  refineStrokes = [];
  refineUndoneStrokes = [];
  activeRefineStroke = null;
  workspace.classList.remove("refining");
  originalFrame.classList.remove("paint-keep");
  resultFrame.classList.remove("paint-drop");
  originalModePill.classList.remove("mode-keep");
  originalModePill.classList.add("hidden");
  resultModePill.classList.remove("mode-drop");
  resultModePill.classList.add("hidden");
  touchupBar.classList.add("hidden");
  refineCanvas.classList.add("hidden");
  refineDropCanvas.classList.add("hidden");
  brushCursor.classList.add("hidden");
  brushCursor.classList.remove("cursor-keep", "cursor-drop");
  touchupBtn.classList.remove("active-tool");
  const canTransform = !!currentResultPath && !eraseActive;
  flipHBtn.disabled = !canTransform;
  flipVBtn.disabled = !canTransform;
  redrawRefineOverlay();
  syncUndoRedoButtons();
}

/** Leaves Refine Cutout mode and restores the live effects preview. */
async function finishTouchup() {
  if (!touchupActive) return;
  while (touchupBusy) await new Promise((r) => window.setTimeout(r, 50));
  const changed = historyIndex > historyFloor;
  endTouchup();
  if (changed) setStatus("Refinement applied.", "success");
  else setStatus("");
  void refreshResultPreview();
}

async function runRefineReevaluate() {
  if (touchupBusy || refineStrokes.length === 0 || !currentImagePath || !currentResultPath) return;

  touchupBusy = true;
  updateRefineButtons();
  const strokes = refineStrokes;
  const refineSourcePath = currentSourceRgbPath ?? currentImagePath;
  setStatus("Re-evaluating\u2026");
  try {
    const res = await invoke<RefineCutoutResult>("refine_cutout", {
      imagePath: refineSourcePath,
      resultPath: currentResultPath,
      strokes,
      model: modelSelect.value || null,
    });
    currentResultPath = res.resultPath;
    await showResultFile(res.resultPath);
    positionTouchupCanvas();
    clearRefineHighlights();
    commitWorkspaceSnapshot("Refine Cutout");
    const secs = (res.elapsedMs / 1000).toFixed(1);
    setStatus(res.engine === "SAM 2.1" ? `Refined with SAM 2.1 (${secs}s).` : `Refined (${secs}s).`, "success");
  } catch (err) {
    console.error("refine_cutout failed:", err);
    showToast(readableError(err), true);
    setStatus("Re-evaluation failed.", "error");
  } finally {
    touchupBusy = false;
    updateRefineButtons();
  }
}

function endRefineStroke() {
  if (!activeRefineStroke) return;
  refineStrokes.push(activeRefineStroke);
  refineUndoneStrokes = [];
  activeRefineStroke = null;
  redrawRefineOverlay();
  updateRefineButtons();
}

function attachRefineCanvasListeners(canvas: HTMLCanvasElement, imgEl: HTMLImageElement, defaultKeep: boolean) {
  canvas.addEventListener("contextmenu", (e) => {
    if (touchupActive) e.preventDefault();
  });

  canvas.addEventListener("pointerdown", (e) => {
    if (!touchupActive || touchupBusy || spacePanHeld) return;
    if (e.button !== 0 && e.button !== 2) return; // left = default mode, right = opposite mode; middle pans
    e.preventDefault();
    canvas.setPointerCapture(e.pointerId);

    const keep = e.button === 2 ? !defaultKeep : defaultKeep;
    const rect = canvas.getBoundingClientRect();
    const fx = (e.clientX - rect.left) / Math.max(1, rect.width);
    const fy = (e.clientY - rect.top) / Math.max(1, rect.height);
    const diameter = Number(brushSize.value);
    const imgW = currentImageWidth || originalImg.naturalWidth || 1;
    const imgH = currentImageHeight || originalImg.naturalHeight || 1;
    const radius = (diameter / 2 / zoom) * (imgW / Math.max(1, imgEl.offsetWidth));

    activeRefineStroke = { keep, radius, points: [[fx * imgW, fy * imgH]] };
    refineUndoneStrokes = [];
    brushCursor.classList.toggle("cursor-keep", keep);
    brushCursor.classList.toggle("cursor-drop", !keep);
    redrawRefineOverlay();
    updateRefineButtons();
  });

  canvas.addEventListener("pointermove", (e) => {
    if (isPanningPreview || spacePanHeld) {
      brushCursor.classList.add("hidden");
      return;
    }
    const cursorKeep = activeRefineStroke && canvas.hasPointerCapture(e.pointerId) ? activeRefineStroke.keep : defaultKeep;
    brushCursor.classList.remove("hidden");
    brushCursor.classList.toggle("cursor-keep", cursorKeep);
    brushCursor.classList.toggle("cursor-drop", !cursorKeep);
    brushCursor.style.left = `${e.clientX}px`;
    brushCursor.style.top = `${e.clientY}px`;

    if (!activeRefineStroke || !canvas.hasPointerCapture(e.pointerId)) return;
    const rect = canvas.getBoundingClientRect();
    const fx = (e.clientX - rect.left) / Math.max(1, rect.width);
    const fy = (e.clientY - rect.top) / Math.max(1, rect.height);

    const imgW = currentImageWidth || originalImg.naturalWidth || 1;
    const imgH = currentImageHeight || originalImg.naturalHeight || 1;
    const last = activeRefineStroke.points[activeRefineStroke.points.length - 1];
    const dx = fx * canvas.width - (last[0] / imgW) * canvas.width;
    const dy = fy * canvas.height - (last[1] / imgH) * canvas.height;
    if (Math.hypot(dx, dy) < 0.5) return;

    activeRefineStroke.points.push([fx * imgW, fy * imgH]);
    redrawRefineOverlay();
  });

  const finishAndResetCursor = () => {
    endRefineStroke();
    brushCursor.classList.toggle("cursor-keep", defaultKeep);
    brushCursor.classList.toggle("cursor-drop", !defaultKeep);
  };
  canvas.addEventListener("pointerup", finishAndResetCursor);
  canvas.addEventListener("pointercancel", finishAndResetCursor);
  canvas.addEventListener("pointerleave", () => {
    brushCursor.classList.add("hidden");
    brushCursor.classList.remove("cursor-keep", "cursor-drop");
  });
}

// Left pane (Original) paints Keep; right pane (Result) paints Drop.
attachRefineCanvasListeners(refineCanvas, originalImg, true);
attachRefineCanvasListeners(refineDropCanvas, resultImg, false);

refineClearBtn.addEventListener("click", clearRefineHighlights);
refineApplyBtn.addEventListener("click", () => void runRefineReevaluate());

brushSize.addEventListener("input", updateBrushCursorSize);

// Keyboard shortcuts while refining: [ and ] change brush size, Enter runs Re-evaluate.
window.addEventListener("keydown", (e) => {
  if (!touchupActive || e.ctrlKey || e.metaKey || e.altKey) return;
  const target = e.target as HTMLElement | null;
  if (target && (target.tagName === "TEXTAREA" || (target.tagName === "INPUT" && (target as HTMLInputElement).type !== "range"))) {
    return;
  }

  if (e.key === "Enter") {
    if (refineStrokes.length > 0 && !touchupBusy) {
      e.preventDefault();
      void runRefineReevaluate();
    }
  } else if (e.key === "[" || e.key === "]") {
    const step = e.key === "]" ? 6 : -6;
    const min = Number(brushSize.min);
    const max = Number(brushSize.max);
    brushSize.value = String(Math.max(min, Math.min(max, Number(brushSize.value) + step)));
    updateBrushCursorSize();
  }
});

touchupBtn.addEventListener("click", () => {
  if (touchupActive) void finishTouchup();
  else {
    if (eraseActive) endErase();
    void startTouchup();
  }
});

touchupCloseBtn.addEventListener("click", () => void finishTouchup());

window.addEventListener("resize", () => {
  if (touchupActive) positionTouchupCanvas();
  if (eraseActive) positionEraseCanvas();
});

// ---------- Copy to clipboard ----------

copyBtn.addEventListener("click", async () => {
  if (!currentResultPath || isProcessing) return;

  copyBtn.disabled = true;
  setStatus("Copying\u2026");
  try {
    // Rendered by the backend so what lands on the clipboard matches what the
    // Result preview shows (including white backdrop when JPG + Transparent).
    const copyBg =
      effectiveBackground() ??
      (exportOptions.bgMode === "transparent" && exportOptions.format === "jpg" ? "#ffffff" : null);
    const bytes = await invoke<ArrayBuffer>("render_cutout_png", {
      resultPath: currentResultPath,
      originalPath: currentBlurSourcePath(),
      background: copyBg,
      backgroundImage: effectiveBackgroundImage(),
      ...effectParams(),
    });
    const blob = new Blob([bytes], { type: "image/png" });
    await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
    setStatus("Copied.", "success");
    showToast("Copied.");
  } catch (err) {
    console.error("copy failed:", err);
    showToast(readableError(err), true);
    setStatus("Copy failed.", "error");
  } finally {
    copyBtn.disabled = !currentResultPath;
  }
});

// ---------- Export ----------

exportBtn.addEventListener("click", async () => {
  if (typeof videoMode !== "undefined" && videoMode) {
    await saveVideoWebp();
    return;
  }
  if (!currentResultPath || !currentImagePath || isProcessing) return;

  // Prevent "Remove Background" from running (and deleting the result file
  // this export is about to read) while the native save dialog is open.
  isProcessing = true;
  removeBgBtn.disabled = true;

  const baseName = sourceStem();
  const fileStem = expandFileTemplate(exportOptions.fileName, baseName);
  const format = exportOptions.format;

  try {
    const destination = await save({
      defaultPath: lastExportDir ? `${lastExportDir}/${fileStem}.${format}` : `${fileStem}.${format}`,
      filters: [{ name: FORMAT_DIALOG_NAMES[format], extensions: [format] }],
    });
    if (!destination) return;

    // Remember the folder (not the exact filename) for next time.
    const dir = destination.slice(0, Math.max(destination.lastIndexOf("\\"), destination.lastIndexOf("/")));
    if (dir) lastExportDir = dir;

    setStatus("Exporting…");
    const info = await invoke<ExportInfo>("export_png", {
      originalPath: currentBlurSourcePath(),
      resultPath: currentResultPath,
      destination,
      format,
      background: effectiveBackground(),
      backgroundImage: effectiveBackgroundImage(),
      ...effectParams(),
    });

    const exportedKb = Math.round(info.exportedSizeBytes / 1024);
    const sizeNote =
      info.originalSizeBytes != null
        ? `${exportedKb} KB (original was ${Math.round(info.originalSizeBytes / 1024)} KB)`
        : `${exportedKb} KB`;

    setStatus(`Saved to ${destination} \u00b7 ${sizeNote}`, "success");
    showToast(`Exported \u00b7 ${sizeNote}`);

    try {
      await revealItemInDir(destination);
    } catch (revealErr) {
      // Non-fatal: exporting succeeded even if we can't open the folder.
      console.warn("Could not reveal exported file:", revealErr);
    }
  } catch (err) {
    console.error("export_png failed:", err);
    showToast(readableError(err), true);
    setStatus("Export failed.", "error");
  } finally {
    isProcessing = false;
    removeBgBtn.disabled = false;
  }
});

// ---------- Clipboard paste ----------

window.addEventListener("paste", async (e) => {
  if (isBlockingModalOpen() || isAnyTaskBusy()) return;
  const items = e.clipboardData?.items;
  if (!items) return;

  for (const item of items) {
    if (!item.type.startsWith("image/")) continue;

    const blob = item.getAsFile();
    if (!blob) continue;

    try {
      // Keep pasted bytes in memory until confirmed so cancelling never writes
      // a temp file to disk.
      const bytes = await blob.arrayBuffer();
      requestReplaceCurrentImage("the pasted image", async () => {
        try {
          const path = await invoke<string>("save_pasted_image", bytes);
          await loadImageFromPath(path);
        } catch (err) {
          console.error("paste failed:", err);
          showToast(readableError(err), true);
        }
      });
    } catch (err) {
      console.error("paste failed:", err);
      showToast(readableError(err), true);
    }
    return;
  }
});

// ---------- Keyboard shortcuts ----------

window.addEventListener("keydown", (e) => {
  const target = e.target as HTMLElement | null;
  if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA")) return;

  if (e.key === "Enter") {
    if (!replaceConfirmOverlay.classList.contains("hidden")) {
      e.preventDefault();
      replaceConfirmBtn.click();
      return;
    }
    if (
      touchupActive ||
      eraseActive ||
      !welcomeOverlay.classList.contains("hidden") ||
      !settingsOverlay.classList.contains("hidden") ||
      !exportOverlay.classList.contains("hidden")
    ) {
      return;
    }
    if (!workspace.classList.contains("hidden") && !removeBgBtn.disabled) {
      removeBgBtn.click();
    }
  } else if (e.key === "Escape") {
    if (!presetDropup.classList.contains("hidden")) {
      closeAllPresetDropups();
    } else if (!replaceConfirmOverlay.classList.contains("hidden")) {
      closeReplaceConfirmModal();
    } else if (!welcomeOverlay.classList.contains("hidden")) {
      void dismissWelcomeModal(false);
    } else if (!settingsOverlay.classList.contains("hidden")) {
      closeSettingsModal();
    } else if (!exportOverlay.classList.contains("hidden")) {
      cancelExportModal();
    } else if (touchupActive) {
      void finishTouchup();
    } else if (eraseActive) {
      endErase();
    } else if (isProcessing && !cancelBtn.classList.contains("hidden")) {
      // Mid-run, Esc cancels the in-progress job.
      cancelBtn.click();
    }
  }
});

// ---------- Theme ----------

type ThemeChoice = "dark" | "light" | "system";
const THEME_STORAGE_KEY = "cutout-theme";

function applyTheme(choice: ThemeChoice) {
  if (choice === "system") {
    document.documentElement.removeAttribute("data-theme");
  } else {
    document.documentElement.setAttribute("data-theme", choice);
  }

  for (const btn of themeToggle.querySelectorAll<HTMLButtonElement>(".theme-option")) {
    btn.classList.toggle("active", btn.dataset.themeChoice === choice);
  }
}

function loadStoredTheme(): ThemeChoice {
  const stored = window.localStorage.getItem(THEME_STORAGE_KEY);
  return stored === "dark" || stored === "light" || stored === "system" ? stored : "system";
}

themeToggle.addEventListener("click", (e) => {
  const btn = (e.target as HTMLElement).closest<HTMLButtonElement>(".theme-option");
  if (!btn) return;

  const choice = btn.dataset.themeChoice as ThemeChoice;
  applyTheme(choice);
  window.localStorage.setItem(THEME_STORAGE_KEY, choice);
  // Picking Dark, Light or System switches a custom theme off.
  if (activeTheme) leaveCustomTheme();
});

type SettingsTab = "general" | "photocraft" | "system" | "about";

function setSettingsTab(tab: SettingsTab) {
  for (const btn of settingsOverlay.querySelectorAll<HTMLButtonElement>(".settings-tab")) {
    const active = btn.dataset.settingsTab === tab;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-selected", active ? "true" : "false");
  }
  for (const pane of settingsOverlay.querySelectorAll<HTMLElement>(".settings-tab-pane")) {
    pane.classList.toggle("active", pane.dataset.settingsPane === tab);
  }
  if (tab === "general" && typeof updateExportUi === "function") {
    updateExportUi();
  }
}

function openSettingsModal(tab?: SettingsTab) {
  if (tab) setSettingsTab(tab);
  settingsOverlay.classList.remove("hidden");
  syncUndoRedoButtons();
  if (typeof updateExportUi === "function") updateExportUi();
  void refreshGpuStatus();
  void refreshMemoryStatus();
  void refreshModelDownloads(false);
}

function closeSettingsModal() {
  settingsOverlay.classList.add("hidden");
  syncUndoRedoButtons();
}

for (const tabBtn of settingsOverlay.querySelectorAll<HTMLButtonElement>(".settings-tab")) {
  tabBtn.addEventListener("click", () => {
    const tab = tabBtn.dataset.settingsTab as SettingsTab | undefined;
    if (tab) setSettingsTab(tab);
  });
}

settingsBtn.addEventListener("click", () => {
  openSettingsModal();
});

settingsCloseBtn.addEventListener("click", () => {
  closeSettingsModal();
});

settingsOverlay.addEventListener("click", (e) => {
  if (e.target === settingsOverlay) {
    closeSettingsModal();
  }
});

// Community links (Discord / feedback / GitHub). Opened through the opener
// plugin so they launch in the user's default browser, not inside the app.
for (const link of settingsOverlay.querySelectorAll<HTMLButtonElement>(".community-link")) {
  link.addEventListener("click", async () => {
    const url = link.dataset.url;
    if (!url) return;
    try {
      await openUrl(url);
    } catch (err) {
      console.error("openUrl failed:", err);
      showToast("Couldn't open the link in your browser.", true);
    }
  });
}

// ---------- Custom themes ----------
// A theme is four colors (accent, background, panels, text), an optional
// background picture (with blur, dim and see-through panels) and a name. The
// other colors are worked out from those four. The working theme is kept in
// localStorage; saved themes are a list there. Built-in themes ship with the
// app. A theme can be exported to / imported from a .cutouttheme file, which
// carries its picture inside.

type ThemeBase = "dark" | "light";
type ThemeFit = "cover" | "contain" | "tile";

interface ThemeDef {
  name: string;
  base: ThemeBase; // which of Dark / Light the colors started from
  accent: string;
  background: string;
  panel: string;
  text: string;
  image: string | null; // path of the picture in Cutout's own folder
  fit: ThemeFit;
  blur: number; // picture blur in pixels, 0-40
  dim: number; // darkening of the picture in percent, 0-90
  seeThrough: number; // how see-through the panels are over the picture, 0-80
}

const THEME_BASE_COLORS: Record<ThemeBase, Pick<ThemeDef, "accent" | "background" | "panel" | "text">> = {
  dark: { accent: "#6c8cff", background: "#0f1115", panel: "#15181f", text: "#eef0f4" },
  light: { accent: "#4f6fe0", background: "#f5f6f8", panel: "#ffffff", text: "#1a1d24" },
};

function builtinTheme(name: string, base: ThemeBase, accent: string, background: string, panel: string, text: string): ThemeDef {
  return { name, base, accent, background, panel, text, image: null, fit: "cover", blur: 0, dim: 30, seeThrough: 20 };
}

const BUILTIN_THEMES: ThemeDef[] = [
  builtinTheme("Midnight Blue", "dark", "#5b8cff", "#0b1020", "#121a30", "#e6ecff"),
  builtinTheme("Forest", "dark", "#4cc38a", "#0d1512", "#14201b", "#e5f2ea"),
  builtinTheme("Sunset", "dark", "#ff7a59", "#1a1114", "#251a1f", "#fbeee8"),
  builtinTheme("Paper", "light", "#b5651d", "#f4efe6", "#fffaf0", "#2b2620"),
  builtinTheme("Rose", "light", "#d6336c", "#fbf1f3", "#ffffff", "#3a1f27"),
];

const THEME_ACTIVE_KEY = "cutout-custom-theme";
const THEMES_SAVED_KEY = "cutout-themes";
const THEME_VAR_NAMES = [
  "--bg-0",
  "--bg-1",
  "--bg-2",
  "--bg-3",
  "--border",
  "--border-hover",
  "--text-0",
  "--text-1",
  "--text-2",
  "--accent",
  "--accent-hover",
  "--accent-dim",
  "--on-accent",
  "--panel",
];

const appBg = document.getElementById("appBg") as HTMLElement;
const appBgImage = document.getElementById("appBgImage") as HTMLElement;
const appBgDim = document.getElementById("appBgDim") as HTMLElement;
const themeSelect = document.getElementById("themeSelect") as HTMLSelectElement;
const themeEditBtn = document.getElementById("themeEditBtn") as HTMLButtonElement;
const themeImportBtn = document.getElementById("themeImportBtn") as HTMLButtonElement;
const themeExportBtn = document.getElementById("themeExportBtn") as HTMLButtonElement;
const themeEditor = document.getElementById("themeEditor") as HTMLElement;
const themeBaseToggle = document.getElementById("themeBaseToggle") as HTMLElement;
const themeAccent = document.getElementById("themeAccent") as HTMLInputElement;
const themeBackground = document.getElementById("themeBackground") as HTMLInputElement;
const themePanel = document.getElementById("themePanel") as HTMLInputElement;
const themeText = document.getElementById("themeText") as HTMLInputElement;
const themeImageBtn = document.getElementById("themeImageBtn") as HTMLButtonElement;
const themeImageRemoveBtn = document.getElementById("themeImageRemoveBtn") as HTMLButtonElement;
const themeImageName = document.getElementById("themeImageName") as HTMLElement;
const themeFit = document.getElementById("themeFit") as HTMLSelectElement;
const themeBlur = document.getElementById("themeBlur") as HTMLInputElement;
const themeDim = document.getElementById("themeDim") as HTMLInputElement;
const themeSeeThrough = document.getElementById("themeSeeThrough") as HTMLInputElement;
const themeName = document.getElementById("themeName") as HTMLInputElement;
const themeSaveBtn = document.getElementById("themeSaveBtn") as HTMLButtonElement;
const themeDeleteBtn = document.getElementById("themeDeleteBtn") as HTMLButtonElement;
const themeResetBtn = document.getElementById("themeResetBtn") as HTMLButtonElement;

/** The theme being shown, or null when plain Dark / Light / System is used. */
let activeTheme: ThemeDef | null = null;
/** What the theme list shows: "" (none), "b:<built-in name>", "s:<saved name>" or "__custom__" (edited, not saved). */
let selectedThemeValue = "";
let savedThemes: ThemeDef[] = [];

// --- color math ---

function hexToRgb(hex: string): [number, number, number] {
  return [parseInt(hex.slice(1, 3), 16), parseInt(hex.slice(3, 5), 16), parseInt(hex.slice(5, 7), 16)];
}

function rgbToHex(r: number, g: number, b: number): string {
  const part = (n: number) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, "0");
  return `#${part(r)}${part(g)}${part(b)}`;
}

/** `amount` of `b` mixed into `a` (0 = a, 1 = b). */
function mixHex(a: string, b: string, amount: number): string {
  const [ar, ag, ab] = hexToRgb(a);
  const [br, bg, bb] = hexToRgb(b);
  return rgbToHex(ar + (br - ar) * amount, ag + (bg - ag) * amount, ab + (bb - ab) * amount);
}

/** Perceived brightness, 0 (black) to 1 (white). */
function brightnessOf(hex: string): number {
  const [r, g, b] = hexToRgb(hex);
  return (0.299 * r + 0.587 * g + 0.114 * b) / 255;
}

function rgbaOf(hex: string, alpha: number): string {
  const [r, g, b] = hexToRgb(hex);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

/** All the CSS variables a theme sets, worked out from its four colors. */
function themeVariables(t: ThemeDef): Record<string, string> {
  const bg2 = mixHex(t.panel, t.text, 0.06);
  const accentHover = brightnessOf(t.background) < 0.5 ? mixHex(t.accent, "#ffffff", 0.15) : mixHex(t.accent, "#000000", 0.15);
  return {
    "--bg-0": t.background,
    "--bg-1": t.panel,
    "--bg-2": bg2,
    "--bg-3": mixHex(t.panel, t.text, 0.12),
    "--border": mixHex(t.panel, t.text, 0.14),
    "--border-hover": mixHex(t.panel, t.text, 0.26),
    "--text-0": t.text,
    "--text-1": mixHex(t.text, t.panel, 0.25),
    "--text-2": mixHex(t.text, t.panel, 0.5),
    "--accent": t.accent,
    "--accent-hover": accentHover,
    "--accent-dim": rgbaOf(t.accent, 0.14),
    "--on-accent": brightnessOf(t.accent) > 0.55 ? "#0b0e14" : "#ffffff",
    "--panel": t.image ? rgbaOf(t.panel, 1 - t.seeThrough / 100) : t.panel,
  };
}

function clearThemeVariables() {
  for (const name of THEME_VAR_NAMES) document.documentElement.style.removeProperty(name);
}

/** Shows a theme on screen: its colors and its background picture. Pass null to go back to Dark / Light / System. */
function applyCustomTheme(theme: ThemeDef | null) {
  activeTheme = theme;
  clearThemeVariables();

  if (!theme) {
    appBg.classList.add("hidden");
    appBgImage.style.backgroundImage = "";
    applyTheme(loadStoredTheme());
    return;
  }

  document.documentElement.setAttribute("data-theme", theme.base);
  for (const [name, value] of Object.entries(themeVariables(theme))) {
    document.documentElement.style.setProperty(name, value);
  }
  // None of Dark / Light / System is in use while a custom theme is.
  for (const btn of themeToggle.querySelectorAll<HTMLButtonElement>(".theme-option")) {
    btn.classList.remove("active");
  }

  if (theme.image) {
    appBg.classList.remove("hidden");
    // The blur is drawn a little past the window edges so they don't fade out.
    appBgImage.style.inset = theme.blur > 0 ? `${-theme.blur * 2}px` : "0";
    appBgImage.style.filter = theme.blur > 0 ? `blur(${theme.blur}px)` : "none";
    appBgImage.style.backgroundImage = `url("${convertFileSrc(theme.image)}")`;
    appBgImage.style.backgroundSize = theme.fit === "tile" ? "auto" : theme.fit;
    appBgImage.style.backgroundRepeat = theme.fit === "tile" ? "repeat" : "no-repeat";
    appBgDim.style.opacity = String(theme.dim / 100);
  } else {
    appBg.classList.add("hidden");
    appBgImage.style.backgroundImage = "";
  }
}

/** Cleans up anything read from storage or from an imported file. */
function normalizeThemeHex(value: unknown): string | null {
  return typeof value === "string" && /^#[0-9a-fA-F]{6}$/.test(value.trim()) ? value.trim().toLowerCase() : null;
}

function themeFileName(path: string): string {
  return path.split(/[\\/]/).pop() ?? path;
}

/** Cleans up anything read from storage or from an imported file. */
function sanitizeTheme(raw: any, fallbackName = "My theme"): ThemeDef | null {
  if (!raw || typeof raw !== "object") return null;
  const base: ThemeBase = raw.base === "light" ? "light" : "dark";
  const defaults = THEME_BASE_COLORS[base];
  const name = typeof raw.name === "string" && raw.name.trim() ? raw.name.trim().slice(0, 40) : fallbackName;
  return {
    name,
    base,
    accent: normalizeThemeHex(raw.accent) ?? defaults.accent,
    background: normalizeThemeHex(raw.background) ?? defaults.background,
    panel: normalizeThemeHex(raw.panel) ?? defaults.panel,
    text: normalizeThemeHex(raw.text) ?? defaults.text,
    image: typeof raw.image === "string" && raw.image ? raw.image : null,
    fit: raw.fit === "contain" || raw.fit === "tile" ? raw.fit : "cover",
    blur: clampInt(raw.blur, 0, 40, 0),
    dim: clampInt(raw.dim, 0, 90, 30),
    seeThrough: clampInt(raw.seeThrough, 0, 80, 20),
  };
}

function cloneTheme(t: ThemeDef): ThemeDef {
  return { ...t };
}

/** The Dark or Light theme that matches what is on screen now, as a starting point for editing. */
function defaultThemeForCurrentBase(): ThemeDef {
  const choice = loadStoredTheme();
  const light = choice === "light" || (choice === "system" && window.matchMedia("(prefers-color-scheme: light)").matches);
  const base: ThemeBase = light ? "light" : "dark";
  return { name: "My theme", base, ...THEME_BASE_COLORS[base], image: null, fit: "cover", blur: 0, dim: 30, seeThrough: 20 };
}

function loadSavedThemes(): ThemeDef[] {
  try {
    const parsed = JSON.parse(window.localStorage.getItem(THEMES_SAVED_KEY) ?? "[]");
    if (!Array.isArray(parsed)) return [];
    return parsed.map((t) => sanitizeTheme(t)).filter((t): t is ThemeDef => t !== null);
  } catch {
    return [];
  }
}

function storeSavedThemes() {
  try {
    window.localStorage.setItem(THEMES_SAVED_KEY, JSON.stringify(savedThemes));
  } catch (err) {
    console.warn("couldn't save themes:", err);
  }
}

function persistActiveTheme() {
  try {
    if (activeTheme) {
      window.localStorage.setItem(THEME_ACTIVE_KEY, JSON.stringify({ theme: activeTheme, selected: selectedThemeValue }));
    } else {
      window.localStorage.removeItem(THEME_ACTIVE_KEY);
    }
  } catch (err) {
    console.warn("couldn't save the theme:", err);
  }
}

/** Deletes picture files that no theme uses any more. */
function pruneThemeImages() {
  const keep = [activeTheme?.image, ...savedThemes.map((t) => t.image)].filter((p): p is string => !!p);
  void invoke("prune_theme_images", { keep }).catch((err) => console.warn("prune_theme_images failed:", err));
}

function renderThemeSelect() {
  themeSelect.innerHTML = "";
  const add = (parent: Node, value: string, label: string) => {
    const opt = document.createElement("option");
    opt.value = value;
    opt.textContent = label;
    parent.appendChild(opt);
  };
  add(themeSelect, "", "Default (Dark / Light / System)");
  if (selectedThemeValue === "__custom__") add(themeSelect, "__custom__", "Custom (not saved)");

  const builtIn = document.createElement("optgroup");
  builtIn.label = "Built-in";
  for (const t of BUILTIN_THEMES) add(builtIn, `b:${t.name}`, t.name);
  themeSelect.appendChild(builtIn);

  if (savedThemes.length > 0) {
    const saved = document.createElement("optgroup");
    saved.label = "Saved";
    for (const t of savedThemes) add(saved, `s:${t.name}`, t.name);
    themeSelect.appendChild(saved);
  }
  themeSelect.value = selectedThemeValue;
  if (themeSelect.value !== selectedThemeValue) themeSelect.value = "";
}

function syncThemeEditorButtons() {
  const name = themeName.value.trim();
  const isBuiltIn = BUILTIN_THEMES.some((b) => b.name.toLowerCase() === name.toLowerCase());
  themeSaveBtn.disabled = !name || isBuiltIn;
  themeDeleteBtn.disabled = !selectedThemeValue.startsWith("s:");
  themeImageRemoveBtn.disabled = !(activeTheme?.image);
}

themeName.addEventListener("input", syncThemeEditorButtons);

/** Puts the working theme's values into the editor controls. */
function fillThemeEditor() {
  const t = activeTheme ?? defaultThemeForCurrentBase();
  themeAccent.value = t.accent;
  themeBackground.value = t.background;
  themePanel.value = t.panel;
  themeText.value = t.text;
  for (const btn of themeBaseToggle.querySelectorAll<HTMLButtonElement>(".theme-option")) {
    btn.classList.toggle("active", btn.dataset.base === t.base);
  }
  themeImageName.textContent = t.image ? themeFileName(t.image) : "No picture";
  themeFit.value = t.fit;
  themeBlur.value = String(t.blur);
  themeDim.value = String(t.dim);
  themeSeeThrough.value = String(t.seeThrough);
  if (document.activeElement !== themeName) {
    themeName.value = selectedThemeValue.startsWith("s:") ? t.name : "";
  }
  syncThemeEditorButtons();
  themeExportBtn.disabled = false;
}

/** Applies a change to the working theme (creating it from Dark or Light on the first edit) and shows it right away. */
function editTheme(change: (t: ThemeDef) => void) {
  const working = activeTheme ?? defaultThemeForCurrentBase();
  const previousImage = working.image;
  change(working);
  if (selectedThemeValue === "" || selectedThemeValue.startsWith("b:")) selectedThemeValue = "__custom__";
  applyCustomTheme(working);
  persistActiveTheme();
  renderThemeSelect();
  fillThemeEditor();
  if (working.image !== previousImage) pruneThemeImages();
}

/** Switches a custom theme off, back to plain Dark / Light / System. */
function leaveCustomTheme() {
  selectedThemeValue = "";
  applyCustomTheme(null);
  persistActiveTheme();
  renderThemeSelect();
  fillThemeEditor();
  pruneThemeImages();
}

/** Makes a theme the working theme (picked from the list, or just imported). */
function useTheme(theme: ThemeDef, selectedValue: string) {
  selectedThemeValue = selectedValue;
  applyCustomTheme(cloneTheme(theme));
  persistActiveTheme();
  renderThemeSelect();
  fillThemeEditor();
  pruneThemeImages();
}

themeSelect.addEventListener("change", () => {
  const value = themeSelect.value;
  if (value === "") {
    leaveCustomTheme();
  } else if (value === "__custom__") {
    // Already the working theme.
  } else if (value.startsWith("b:")) {
    const theme = BUILTIN_THEMES.find((t) => `b:${t.name}` === value);
    if (theme) useTheme(theme, value);
  } else if (value.startsWith("s:")) {
    const theme = savedThemes.find((t) => `s:${t.name}` === value);
    if (theme) useTheme(theme, value);
  }
});

themeEditBtn.addEventListener("click", () => {
  themeEditor.classList.toggle("hidden");
  fillThemeEditor();
});

themeBaseToggle.addEventListener("click", (e) => {
  const btn = (e.target as HTMLElement).closest<HTMLButtonElement>(".theme-option");
  const base = btn?.dataset.base;
  if (base !== "dark" && base !== "light") return;
  editTheme((t) => {
    t.base = base;
    Object.assign(t, THEME_BASE_COLORS[base]);
  });
});

for (const [input, key] of [
  [themeAccent, "accent"],
  [themeBackground, "background"],
  [themePanel, "panel"],
  [themeText, "text"],
] as const) {
  input.addEventListener("input", () => {
    const hex = normalizeThemeHex(input.value);
    if (hex) editTheme((t) => (t[key] = hex));
  });
}

for (const [slider, key] of [
  [themeBlur, "blur"],
  [themeDim, "dim"],
  [themeSeeThrough, "seeThrough"],
] as const) {
  slider.addEventListener("input", () => editTheme((t) => (t[key] = Number(slider.value))));
}

themeFit.addEventListener("change", () => {
  const fit = themeFit.value;
  if (fit === "cover" || fit === "contain" || fit === "tile") editTheme((t) => (t.fit = fit));
});

themeImageBtn.addEventListener("click", async () => {
  try {
    const selected = await open({
      multiple: false,
      title: "Choose a background picture",
      filters: [{ name: "Images", extensions: ["png", "jpg", "jpeg", "webp", "bmp", "gif"] }],
    });
    if (typeof selected !== "string") return;
    const stored = await invoke<string>("import_theme_image", { sourcePath: selected });
    editTheme((t) => (t.image = stored));
  } catch (err) {
    console.error("import_theme_image failed:", err);
    showToast(readableError(err), true);
  }
});

themeImageRemoveBtn.addEventListener("click", () => {
  if (activeTheme?.image) editTheme((t) => (t.image = null));
});

themeResetBtn.addEventListener("click", () => {
  const base = activeTheme?.base ?? defaultThemeForCurrentBase().base;
  editTheme((t) => {
    t.base = base;
    Object.assign(t, THEME_BASE_COLORS[base]);
    t.image = null;
    t.fit = "cover";
    t.blur = 0;
    t.dim = 30;
    t.seeThrough = 20;
  });
});

themeSaveBtn.addEventListener("click", () => {
  const name = themeName.value.trim().slice(0, 40);
  if (!name) {
    showToast("Type a name for the theme first.", true);
    return;
  }
  if (BUILTIN_THEMES.some((t) => t.name.toLowerCase() === name.toLowerCase())) {
    showToast("That name belongs to a built-in theme. Pick another one.", true);
    return;
  }
  const working = activeTheme ?? defaultThemeForCurrentBase();
  const toSave: ThemeDef = { ...cloneTheme(working), name };
  savedThemes = savedThemes.filter((t) => t.name.toLowerCase() !== name.toLowerCase());
  savedThemes.push(toSave);
  storeSavedThemes();
  useTheme(toSave, `s:${name}`);
  showToast(`Saved theme "${name}".`);
});

themeDeleteBtn.addEventListener("click", () => {
  if (!selectedThemeValue.startsWith("s:")) return;
  const name = selectedThemeValue.slice(2);
  savedThemes = savedThemes.filter((t) => t.name !== name);
  storeSavedThemes();
  leaveCustomTheme();
  showToast(`Deleted theme "${name}".`);
});

themeExportBtn.addEventListener("click", async () => {
  const theme = activeTheme ?? defaultThemeForCurrentBase();
  try {
    const destination = await save({
      defaultPath: `${theme.name}.cutouttheme`,
      filters: [{ name: "Cutout theme", extensions: ["cutouttheme"] }],
    });
    if (!destination) return;
    await invoke("export_theme", {
      destination,
      themeJson: JSON.stringify(theme),
      imagePath: theme.image,
    });
    showToast("Theme exported.");
  } catch (err) {
    console.error("export_theme failed:", err);
    showToast(readableError(err), true);
  }
});

themeImportBtn.addEventListener("click", async () => {
  try {
    const selected = await open({
      multiple: false,
      title: "Import a theme",
      filters: [{ name: "Cutout theme", extensions: ["cutouttheme"] }],
    });
    if (typeof selected !== "string") return;
    const text = await invoke<string>("import_theme", { sourcePath: selected });
    const theme = sanitizeTheme(JSON.parse(text), "Imported theme");
    if (!theme) throw "That isn't a Cutout theme file.";

    // Never overwrite a built-in or saved theme by accident: pick a free name.
    const taken = (n: string) =>
      BUILTIN_THEMES.some((t) => t.name.toLowerCase() === n.toLowerCase()) ||
      savedThemes.some((t) => t.name.toLowerCase() === n.toLowerCase());
    const baseName = theme.name;
    let counter = 2;
    while (taken(theme.name)) theme.name = `${baseName.slice(0, 34)} (${counter++})`;

    savedThemes.push(theme);
    storeSavedThemes();
    useTheme(theme, `s:${theme.name}`);
    showToast(`Imported theme "${theme.name}".`);
  } catch (err) {
    console.error("import_theme failed:", err);
    showToast(readableError(err), true);
  }
});

/** Restores the saved themes and the theme that was on screen last time. */
function initCustomThemes() {
  savedThemes = loadSavedThemes();
  try {
    const stored = JSON.parse(window.localStorage.getItem(THEME_ACTIVE_KEY) ?? "null");
    const theme = stored ? sanitizeTheme(stored.theme) : null;
    if (theme) {
      selectedThemeValue = typeof stored.selected === "string" ? stored.selected : "__custom__";
      applyCustomTheme(theme);
    }
  } catch (err) {
    console.warn("couldn't restore the theme:", err);
  }
  renderThemeSelect();
  fillThemeEditor();
  pruneThemeImages();
}

// ---------- GPU acceleration ----------

interface GpuAdapterInfo {
  name: string;
  dedicated: boolean;
  memoryMb: number;
}

interface GpuStatus {
  technology: string | null; // the GPU technology for this OS, null when there isn't one
  experimental: boolean; // true on Linux: Auto never uses the GPU there, only On does
  mode: "auto" | "on" | "off";
  usingGpu: boolean; // whether the next cutout will try the GPU
  card: string | null; // the graphics card that will be used
  adapters: GpuAdapterInfo[]; // every graphics adapter found
  lastBackend: string | null; // what the most recent cutout ran on
  lastError: string | null; // why the GPU couldn't be used the last time it was tried
}

type GpuMode = "auto" | "on" | "off";

const GPU_STORAGE_KEY = "cutout-gpu-mode";
const gpuToggle = document.getElementById("gpuToggle") as HTMLElement;
const gpuStatusBadge = document.getElementById("gpuStatusBadge") as HTMLElement;
const gpuStatusText = document.getElementById("gpuStatusText") as HTMLElement;
const gpuExperimentalNote = document.getElementById("gpuExperimentalNote") as HTMLElement;
let gpuMode: GpuMode = (() => {
  const saved = window.localStorage.getItem(GPU_STORAGE_KEY);
  return saved === "on" || saved === "off" ? saved : "auto";
})();
let lastGpuStatus: GpuStatus | null = null;

function compactGpuName(card: string): string {
  return card
    .replace(/^NVIDIA\s+GeForce\s+/i, "")
    .replace(/^AMD\s+Radeon\s+/i, "Radeon ")
    .replace(/^Intel\(R\)\s+/i, "Intel ")
    .trim();
}

async function refreshGpuStatus() {
  for (const btn of gpuToggle.querySelectorAll<HTMLButtonElement>(".theme-option")) {
    btn.classList.toggle("active", btn.dataset.gpu === gpuMode);
  }
  try {
    const s = await invoke<GpuStatus>("gpu_status");
    lastGpuStatus = s;
    gpuExperimentalNote.classList.toggle("hidden", !s.experimental);

    let badge = "CPU";
    let tip = "";
    let errorNote = "";
    if (!s.technology || s.mode === "off" || (s.mode === "auto" && s.experimental)) {
      badge = "CPU";
    } else if (s.usingGpu && s.card) {
      badge = compactGpuName(s.card);
      tip = `${s.card} \u00b7 ${s.technology}`;
    } else if (s.usingGpu && s.technology) {
      badge = s.technology;
    } else {
      badge = "CPU";
    }

    if (s.usingGpu && s.lastBackend === "CPU") {
      errorNote = s.lastError
        ? `GPU fell back to CPU: ${s.lastError.slice(0, 180)}`
        : "Last run fell back to CPU.";
    } else if (s.lastError) {
      errorNote = s.lastError.slice(0, 180);
    }

    gpuStatusBadge.textContent = badge;
    setTip(gpuStatusBadge, tip);
    gpuStatusText.textContent = errorNote;
    gpuStatusText.classList.toggle("hidden", !errorNote);
    if (typeof renderModelDownloads === "function") renderModelDownloads();
  } catch (err) {
    console.warn("gpu_status failed:", err);
  }
}

gpuToggle.addEventListener("click", async (e) => {
  const btn = (e.target as HTMLElement).closest<HTMLButtonElement>(".theme-option");
  const mode = btn?.dataset.gpu;
  if (mode !== "auto" && mode !== "on" && mode !== "off") return;
  gpuMode = mode;
  window.localStorage.setItem(GPU_STORAGE_KEY, gpuMode);
  try {
    await invoke("set_gpu_mode", { mode: gpuMode });
  } catch (err) {
    console.error("set_gpu_mode failed:", err);
    showToast(readableError(err), true);
  }
  await refreshGpuStatus();
});

/** " \u00b7 CPU" or " \u00b7 GPU (DirectML)" for the status line after a cutout. */
function backendNote(backend: string | null | undefined): string {
  if (!backend) return "";
  return backend === "CPU" ? " \u00b7 CPU" : ` \u00b7 GPU (${backend})`;
}

// ---------- Memory and speed ----------
// Low-memory mode (for PCs with little RAM) and the processing resolution.
// The backend does the work; this keeps the choice and shows the status.

interface MemoryStatus {
  totalMb: number | null;
  lowMemory: boolean; // low-memory mode is in effect now
  mode: "auto" | "on" | "off";
  resolutionMode: "auto" | "full" | "reduced";
  resolutionPercent: number; // share of a model's own size the AI runs at
}

type LowMemMode = "auto" | "on" | "off";
type ResMode = "auto" | "full" | "reduced";

const LOWMEM_STORAGE_KEY = "cutout-lowmem-mode";
const RES_STORAGE_KEY = "cutout-res-mode";
const HEAVY_MODELS = ["best", "best-plus"]; // the models that use the most memory
const ramStatusBadge = document.getElementById("ramStatusBadge") as HTMLElement;
const lowMemToggle = document.getElementById("lowMemToggle") as HTMLElement;
const lowMemStatusText = document.getElementById("lowMemStatusText") as HTMLElement;
const resToggle = document.getElementById("resToggle") as HTMLElement;
const resStatusText = document.getElementById("resStatusText") as HTMLElement;

let lowMemMode: LowMemMode = (() => {
  const saved = window.localStorage.getItem(LOWMEM_STORAGE_KEY);
  return saved === "on" || saved === "off" ? saved : "auto";
})();
let resMode: ResMode = (() => {
  const saved = window.localStorage.getItem(RES_STORAGE_KEY);
  return saved === "full" || saved === "reduced" ? saved : "auto";
})();
let memoryStatus: MemoryStatus | null = null;
const warnedHeavyModels = new Set<string>();

/** Once per model and session: a heads-up before a memory-hungry model runs while low-memory mode is on. */
function warnIfHeavyModel(key: string) {
  if (!memoryStatus?.lowMemory || !HEAVY_MODELS.includes(key) || warnedHeavyModels.has(key)) return;
  warnedHeavyModels.add(key);
  showToast("Uses more RAM. Switch to Balanced if memory is tight.");
}

async function refreshMemoryStatus() {
  for (const btn of lowMemToggle.querySelectorAll<HTMLButtonElement>(".theme-option")) {
    btn.classList.toggle("active", btn.dataset.lowmem === lowMemMode);
  }
  for (const btn of resToggle.querySelectorAll<HTMLButtonElement>(".theme-option")) {
    btn.classList.toggle("active", btn.dataset.res === resMode);
  }
  try {
    const s = await invoke<MemoryStatus>("memory_status");
    memoryStatus = s;
    ramStatusBadge.textContent = s.totalMb ? `${Math.round(s.totalMb / 1024)} GB RAM` : "";
    lowMemStatusText.textContent = s.lowMemory ? "On" : "Off";
    resStatusText.textContent = s.resolutionPercent >= 100 ? "100%" : `${s.resolutionPercent}%`;
    if (typeof renderModelDownloads === "function") renderModelDownloads();
  } catch (err) {
    console.warn("memory_status failed:", err);
  }
}

async function applyMemoryOptions() {
  window.localStorage.setItem(LOWMEM_STORAGE_KEY, lowMemMode);
  window.localStorage.setItem(RES_STORAGE_KEY, resMode);
  try {
    await invoke("set_memory_options", { lowmem: lowMemMode, resolution: resMode });
  } catch (err) {
    console.error("set_memory_options failed:", err);
    showToast(readableError(err), true);
  }
  await refreshMemoryStatus();
  // The model list marks the memory-hungry models while low-memory mode is on.
  await initModelPicker();
}

lowMemToggle.addEventListener("click", (e) => {
  const mode = (e.target as HTMLElement).closest<HTMLButtonElement>(".theme-option")?.dataset.lowmem;
  if (mode !== "auto" && mode !== "on" && mode !== "off") return;
  lowMemMode = mode;
  void applyMemoryOptions();
});

resToggle.addEventListener("click", (e) => {
  const mode = (e.target as HTMLElement).closest<HTMLButtonElement>(".theme-option")?.dataset.res;
  if (mode !== "auto" && mode !== "full" && mode !== "reduced") return;
  resMode = mode;
  void applyMemoryOptions();
});

// ---------- Update check ----------
// The only time Cutout talks to the internet: when this button is clicked.

interface UpdateInfo {
  current: string;
  latest: string;
  updateAvailable: boolean;
  url: string;
}

const checkUpdatesBtn = document.getElementById("checkUpdatesBtn") as HTMLButtonElement;
const updateStatus = document.getElementById("updateStatus") as HTMLElement;
const openUpdateBtn = document.getElementById("openUpdateBtn") as HTMLButtonElement;
let updateUrl: string | null = null;

checkUpdatesBtn.addEventListener("click", async () => {
  checkUpdatesBtn.disabled = true;
  openUpdateBtn.classList.add("hidden");
  updateStatus.classList.remove("hidden");
  updateStatus.textContent = "Checking…";
  try {
    const info = await invoke<UpdateInfo>("check_for_updates");
    if (info.updateAvailable) {
      updateUrl = info.url;
      updateStatus.textContent = `v${info.latest} available (current: v${info.current}).`;
      openUpdateBtn.classList.remove("hidden");
    } else {
      updateStatus.textContent = `Up to date (v${info.current}).`;
    }
  } catch (err) {
    console.error("check_for_updates failed:", err);
    updateStatus.textContent = readableError(err);
  } finally {
    checkUpdatesBtn.disabled = false;
  }
});

openUpdateBtn.addEventListener("click", async () => {
  if (!updateUrl) return;
  try {
    await openUrl(updateUrl);
  } catch (err) {
    console.error("openUrl failed:", err);
    showToast("Couldn't open link.", true);
  }
});

// ---------- Model picker ----------

const MODEL_NAMES: Record<string, string> = {
  fast: "Fast (U2Netp)",
  balanced: "Balanced (IS-Net)",
  best: "Best (BiRefNet Lite)",
  "best-plus": "Best+ (BiRefNet Full)",
  eraser: "Object Eraser (LaMa)",
  "video-tracker": "Video Tracker (SAM 2.1 Tiny)",
};
const MODEL_STORAGE_KEY = "cutout-model";

// The latest list of usable models, and whether the dropdowns' change
// listeners are attached yet (the picker is rebuilt after importing or
// removing a custom model, so the listeners must only be added once).
let modelOptions: ModelAvailability[] = [];
let modelListenersAttached = false;
let currentModelKey = "best";

function syncRemoveBgModelTip() {
  if (typeof videoMode !== "undefined" && videoMode) {
    setTip(removeBgBtn, "Model: SAM 2.1 Tiny (Video)");
    return;
  }
  const opt = modelSelect.options[modelSelect.selectedIndex];
  const label = opt?.textContent?.trim() || MODEL_NAMES[currentModelKey] || currentModelKey;
  setTip(removeBgBtn, `Model: ${label}`);
}

function setModelSelectsLoading(loading: boolean) {
  modelSelect.disabled = loading;
  if (loading) {
    modelSelect.innerHTML = "";
    const opt = document.createElement("option");
    opt.textContent = "Loading models…";
    modelSelect.appendChild(opt);
  }
}

async function initModelPicker() {
  setModelSelectsLoading(true);

  // Whether low-memory mode is on decides the default model and the labels.
  try {
    memoryStatus = await invoke<MemoryStatus>("memory_status");
  } catch (err) {
    console.warn("memory_status failed:", err);
  }

  let models: ModelAvailability[] = [];
  try {
    models = await invoke<ModelAvailability[]>("list_available_models");
  } catch (err) {
    console.error("list_available_models failed:", err);
  }

  const usable = models.filter((m) => m.available);
  const options: ModelAvailability[] =
    usable.length > 0 ? usable : [{ key: "best", available: true, sizeMb: null, description: "" }];

  const stored = window.localStorage.getItem(MODEL_STORAGE_KEY);
  const lowMem = memoryStatus?.lowMemory ?? false;
  const preferred =
    lowMem && options.some((m) => m.key === "balanced")
      ? "balanced"
      : options.some((m) => m.key === "best")
        ? "best"
        : options[0].key;
  const selected = options.some((m) => m.key === stored) ? stored! : preferred;

  currentModelKey = selected;

  modelSelect.disabled = false;
  modelSelect.innerHTML = "";
  for (const m of options) {
    const opt = document.createElement("option");
    opt.value = m.key;
    opt.textContent = (m.name ?? MODEL_NAMES[m.key] ?? m.key) + (lowMem && HEAVY_MODELS.includes(m.key) ? " \u00b7 high memory" : "");
    modelSelect.appendChild(opt);
  }
  modelSelect.value = selected;

  modelOptions = options;
  syncRemoveBgModelTip();
  if (!modelListenersAttached) {
    modelListenersAttached = true;
    modelSelect.addEventListener("change", () => {
      currentModelKey = modelSelect.value;
      warnIfHeavyModel(modelSelect.value);
      window.localStorage.setItem(MODEL_STORAGE_KEY, modelSelect.value);
      syncRemoveBgModelTip();
    });
  }
}

// ---------- Built-in & optional model catalog + hardware recommendation ----------

interface BundledModelStatus {
  key: string;
  installed: boolean; // the file is on this computer
  downloaded: boolean; // ...and it is a download, so it can be removed again
}

interface ModelDownloadProgress {
  key: string;
  phase: "starting" | "downloading" | "verifying" | "done";
  downloaded: number;
  total: number;
}

interface ModelCatalogItem {
  key: string;
  shortTitle: string;
  sublabel: string;
  fullLabel: string;
  sizeLabel: string;
  group: "cutout" | "addon";
}

const MODEL_CATALOG: ModelCatalogItem[] = [
  { key: "fast", shortTitle: "Fast", sublabel: "U2Netp · quick", fullLabel: "Fast · U2Netp", sizeLabel: "~4 MB", group: "cutout" },
  { key: "balanced", shortTitle: "Balanced", sublabel: "IS-Net · everyday", fullLabel: "Balanced · IS-Net", sizeLabel: "~170 MB", group: "cutout" },
  { key: "best", shortTitle: "Best", sublabel: "BiRefNet Lite", fullLabel: "Best · BiRefNet Lite", sizeLabel: "~214 MB", group: "cutout" },
  { key: "best-plus", shortTitle: "Best+", sublabel: "BiRefNet Full", fullLabel: "Best+ · BiRefNet Full", sizeLabel: "~467 MB", group: "cutout" },
  { key: "eraser", shortTitle: "Object Eraser", sublabel: "LaMa inpainting", fullLabel: "Object Eraser · LaMa", sizeLabel: "~198 MB", group: "addon" },
  { key: "video-tracker", shortTitle: "Video Tracker", sublabel: "SAM 2.1 Tiny", fullLabel: "Video · SAM 2.1", sizeLabel: "~181 MB", group: "addon" },
];

interface HardwareRecommendation {
  key: "fast" | "balanced" | "best" | "best-plus";
  hwPillText: string;
}

function getHardwareRecommendation(): HardwareRecommendation {
  const totalMb = memoryStatus?.totalMb ?? null;
  const totalGb = totalMb ? Math.round(totalMb / 1024) : null;
  const hasDedicatedGpu =
    !!lastGpuStatus &&
    (lastGpuStatus.adapters.some((a) => a.dedicated) ||
      (lastGpuStatus.usingGpu && lastGpuStatus.technology === "CoreML") ||
      (lastGpuStatus.usingGpu && !!lastGpuStatus.card));
  const gpuShort = hasDedicatedGpu
    ? lastGpuStatus?.card || (lastGpuStatus?.technology === "CoreML" ? "Apple Silicon" : "Dedicated GPU")
    : "CPU";

  let key: HardwareRecommendation["key"];
  if (totalMb !== null && totalMb < 6144) {
    key = "fast";
  } else if (hasDedicatedGpu && (totalMb === null || totalMb >= 15360)) {
    key = "best-plus";
  } else if (hasDedicatedGpu || (totalMb !== null && totalMb >= 11264 && !memoryStatus?.lowMemory)) {
    key = "best";
  } else {
    key = "balanced";
  }

  const hwParts: string[] = [];
  if (hasDedicatedGpu) hwParts.push(gpuShort.length > 26 ? `${gpuShort.slice(0, 24)}\u2026` : gpuShort);
  else hwParts.push("CPU");
  if (totalGb !== null) hwParts.push(`${totalGb} GB RAM`);

  const hwPillText = hwParts.join(" \u00b7 ");
  return { key, hwPillText };
}

const modelsSection = document.getElementById("modelsSection") as HTMLElement;
const modelDownloadList = document.getElementById("modelDownloadList") as HTMLElement;
let bundledStatus: BundledModelStatus[] = [];
let downloadingKey: string | null = null;
let downloadProgress: ModelDownloadProgress | null = null;
let downloadMessage: { key: string; text: string; isError: boolean } | null = null;

function megabytes(bytes: number): string {
  return (bytes / (1024 * 1024)).toFixed(bytes >= 100 * 1024 * 1024 ? 0 : 1);
}

function renderModelDownloads() {
  modelsSection.classList.remove("hidden");
  const rec = getHardwareRecommendation();

  const statusByKey = new Map(bundledStatus.map((s) => [s.key, s]));
  modelDownloadList.innerHTML = "";

  const groups: Array<{ label: string; items: ModelCatalogItem[] }> = [
    { label: "Cutout Models", items: MODEL_CATALOG.filter((m) => m.group === "cutout") },
    { label: "Optional Add-ons", items: MODEL_CATALOG.filter((m) => m.group === "addon") },
  ];

  for (const group of groups) {
    const heading = document.createElement("div");
    heading.className = "model-group-label";
    heading.textContent = group.label;
    modelDownloadList.appendChild(heading);

    for (const item of group.items) {
      const s: BundledModelStatus = statusByKey.get(item.key) ?? {
        key: item.key,
        installed: false,
        downloaded: false,
      };
      const row = document.createElement("div");
      row.className = "model-dl-row";

      const top = document.createElement("div");
      top.className = "model-dl-top";

      const nameWrap = document.createElement("div");
      nameWrap.className = "model-dl-name-wrap";

      const name = document.createElement("span");
      name.className = "model-dl-name";
      name.textContent = item.fullLabel;
      nameWrap.appendChild(name);

      const sizeEl = document.createElement("span");
      sizeEl.className = "model-dl-size";
      sizeEl.textContent = item.sizeLabel;
      nameWrap.appendChild(sizeEl);

      if (item.key === rec.key) {
        const pill = document.createElement("span");
        pill.className = "model-pill recommended";
        pill.textContent = "Recommended";
        nameWrap.appendChild(pill);
      }

      const actions = document.createElement("div");
      actions.className = "model-dl-actions";

      if (downloadingKey === item.key) {
        const cancel = document.createElement("button");
        cancel.className = "btn btn-cancel btn-small";
        cancel.textContent = "Cancel";
        cancel.addEventListener("click", () => void invoke("cancel_model_download"));
        actions.appendChild(cancel);

        const p = downloadProgress;
        const bar = document.createElement("div");
        bar.className = "model-progress";
        const fill = document.createElement("div");
        fill.className = "model-progress-bar";
        const percent = p && p.total > 0 ? Math.min(100, (p.downloaded / p.total) * 100) : 0;
        fill.style.width = `${percent}%`;
        bar.appendChild(fill);

        const status = document.createElement("div");
        status.className = "model-dl-status tabular";
        status.textContent =
          !p || p.phase === "starting"
            ? "Connecting\u2026"
            : p.phase === "verifying"
              ? "Verifying SHA-256\u2026"
              : `${megabytes(p.downloaded)} / ${megabytes(p.total)} MB`;
        top.append(nameWrap, actions);
        row.append(top, bar, status);
      } else {
        if (!s.installed) {
          const get = document.createElement("button");
          get.className = "btn btn-secondary btn-small";
          get.textContent = downloadMessage?.key === item.key && downloadMessage.isError ? "Retry" : "Download";
          get.disabled = downloadingKey !== null;
          get.addEventListener("click", () => void startModelDownload(item.key));
          actions.appendChild(get);
        } else if (s.downloaded) {
          const badge = document.createElement("span");
          badge.className = "model-pill downloaded";
          badge.textContent = "Downloaded";
          const remove = document.createElement("button");
          remove.className = "btn btn-cancel btn-small";
          remove.textContent = "Remove";
          remove.disabled = downloadingKey !== null;
          remove.addEventListener("click", async () => {
            try {
              await invoke("delete_downloaded_model", { key: item.key });
              await refreshModelDownloads();
            } catch (err) {
              showToast(readableError(err), true);
            }
          });
          actions.append(badge, remove);
        } else {
          const badge = document.createElement("span");
          badge.className = "model-pill bundled";
          badge.textContent = "Bundled";
          actions.appendChild(badge);
        }

        top.append(nameWrap, actions);
        row.appendChild(top);

        if (downloadMessage?.key === item.key) {
          const status = document.createElement("div");
          status.className = "model-dl-status";
          status.textContent = downloadMessage.text;
          status.classList.toggle("error", downloadMessage.isError);
          row.appendChild(status);
        }
      }

      modelDownloadList.appendChild(row);
    }
  }

  if (typeof renderWelcomeModelState === "function") {
    renderWelcomeModelState();
  }
  if (typeof syncVideoModelDownloadUi === "function") {
    syncVideoModelDownloadUi();
  }
}

/** Reads which bundled models are on this computer and redraws the list. */
async function refreshModelDownloads(rebuildPicker = true) {
  try {
    bundledStatus = await invoke<BundledModelStatus[]>("bundled_models_status");
  } catch (err) {
    console.warn("bundled_models_status failed:", err);
    bundledStatus = [];
  }
  renderModelDownloads();
  if (rebuildPicker) await initModelPicker();
}

async function startModelDownload(key: string) {
  if (downloadingKey) return;
  downloadingKey = key;
  downloadMessage = null;
  downloadProgress = { key, phase: "starting", downloaded: 0, total: 0 };
  renderModelDownloads();
  try {
    await invoke("download_model", { key });
    downloadMessage = null;
    showToast(`${MODEL_NAMES[key] ?? key} ready.`);
  } catch (err) {
    const message = readableError(err);
    downloadMessage =
      message === "Cancelled."
        ? { key, text: "Download cancelled.", isError: false }
        : { key, text: message, isError: true };
    if (message !== "Cancelled.") console.error("download_model failed:", err);
  } finally {
    downloadingKey = null;
    downloadProgress = null;
    await refreshModelDownloads();
  }
}

listen<ModelDownloadProgress>("model-download-progress", (event) => {
  if (event.payload.key !== downloadingKey) return;
  downloadProgress = event.payload;
  renderModelDownloads();
});

/** Opens Settings directly on the System tab (Models + Hardware). */
function openSettingsAtModels() {
  openSettingsModal("system");
}

// ---------- File name pattern ----------

fileNameTemplate.addEventListener("input", () => {
  exportOptions.fileName = fileNameTemplate.value.trim() ? fileNameTemplate.value.slice(0, 80) : DEFAULT_FILE_TEMPLATE;
  saveExportOptions();
  updateExportUi();
});

fileNameTemplate.addEventListener("blur", () => {
  fileNameTemplate.value = exportOptions.fileName;
});

// ---------- Object Eraser (LaMa) ----------
// Paint over unwanted objects on Original (or Result when a cutout exists) and
// fill them in locally via LaMa into Result.

/** A stroke for the eraser: radius and points are in the photo's own pixels. */
interface EraseStroke {
  radius: number;
  points: [number, number][];
}

const eraseBtn = document.getElementById("eraseBtn") as HTMLButtonElement;
const eraseBar = document.getElementById("eraseBar") as HTMLElement;
const eraseBrushSize = document.getElementById("eraseBrushSize") as HTMLInputElement;
const eraseBrushSizeVal = document.getElementById("eraseBrushSizeVal") as HTMLElement;
const eraseClearBtn = document.getElementById("eraseClearBtn") as HTMLButtonElement;
const eraseApplyBtn = document.getElementById("eraseApplyBtn") as HTMLButtonElement;
const eraseDoneBtn = document.getElementById("eraseDoneBtn") as HTMLButtonElement;
const eraseCanvas = document.getElementById("eraseCanvas") as HTMLCanvasElement;
const eraseResultCanvas = document.getElementById("eraseResultCanvas") as HTMLCanvasElement;

interface EraseBackendResult {
  rgbPath: string;
  cutoutPath: string | null;
  reCutEdges: boolean;
}

let eraseActive = false;
let eraseBusy = false; // true while the backend is erasing
let erasePending: EraseStroke[] = []; // painted, not yet erased (in image pixel coordinates)
let eraseUndoneStrokes: EraseStroke[] = [];
let eraseActiveStroke: EraseStroke | null = null;

function updateEraseCursor() {
  const diameter = Number(eraseBrushSize.value);
  brushCursor.style.width = `${diameter}px`;
  brushCursor.style.height = `${diameter}px`;
  eraseBrushSizeVal.textContent = `${diameter}px`;
  updateSliderFill(eraseBrushSize);
}

function updateEraseButtons() {
  const hasStrokes = erasePending.length > 0 || !!eraseActiveStroke;
  eraseApplyBtn.disabled = eraseBusy || erasePending.length === 0;
  eraseClearBtn.disabled = eraseBusy || !hasStrokes;
  eraseDoneBtn.disabled = eraseBusy;
  syncUndoRedoButtons();
}

function clearEraseStrokes() {
  erasePending = [];
  eraseUndoneStrokes = [];
  eraseActiveStroke = null;
  redrawEraseOverlay();
  updateEraseButtons();
}

function drawEraseStrokesOn(canvas: HTMLCanvasElement, strokes: EraseStroke[]) {
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  if (strokes.length === 0 || currentImageWidth <= 0 || currentImageHeight <= 0) return;
  const sx = canvas.width / currentImageWidth;
  const sy = canvas.height / currentImageHeight;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  ctx.strokeStyle = "rgba(255, 59, 48, 0.55)";
  ctx.fillStyle = "rgba(255, 59, 48, 0.55)";
  for (const stroke of strokes) {
    const w = Math.max(2, stroke.radius * 2 * sx);
    ctx.lineWidth = w;
    if (stroke.points.length === 1) {
      ctx.beginPath();
      ctx.arc(stroke.points[0][0] * sx, stroke.points[0][1] * sy, w / 2, 0, Math.PI * 2);
      ctx.fill();
    } else if (stroke.points.length > 1) {
      ctx.beginPath();
      ctx.moveTo(stroke.points[0][0] * sx, stroke.points[0][1] * sy);
      for (const p of stroke.points.slice(1)) ctx.lineTo(p[0] * sx, p[1] * sy);
      ctx.stroke();
    }
  }
}

/** Positions the Erase overlay canvas(es) over Original (and Result when a cutout exists). */
function positionEraseCanvas() {
  eraseCanvas.style.left = `${originalImg.offsetLeft}px`;
  eraseCanvas.style.top = `${originalImg.offsetTop}px`;
  eraseCanvas.style.width = `${originalImg.offsetWidth}px`;
  eraseCanvas.style.height = `${originalImg.offsetHeight}px`;
  eraseCanvas.width = Math.max(1, originalImg.offsetWidth);
  eraseCanvas.height = Math.max(1, originalImg.offsetHeight);

  if (hasCutoutResult && !resultImg.classList.contains("hidden")) {
    eraseResultCanvas.style.left = `${resultImg.offsetLeft}px`;
    eraseResultCanvas.style.top = `${resultImg.offsetTop}px`;
    eraseResultCanvas.style.width = `${resultImg.offsetWidth}px`;
    eraseResultCanvas.style.height = `${resultImg.offsetHeight}px`;
    eraseResultCanvas.width = Math.max(1, resultImg.offsetWidth);
    eraseResultCanvas.height = Math.max(1, resultImg.offsetHeight);
  }
  redrawEraseOverlay();
}

function redrawEraseOverlay() {
  const all = eraseActiveStroke ? [...erasePending, eraseActiveStroke] : erasePending;
  drawEraseStrokesOn(eraseCanvas, all);
  if (!eraseResultCanvas.classList.contains("hidden")) {
    drawEraseStrokesOn(eraseResultCanvas, all);
  }
}

async function startErase() {
  if (!currentImagePath || isProcessing || eraseActive) return;
  if (touchupActive) {
    await finishTouchup();
  }

  // The eraser needs its own model (a download in the Lite package).
  try {
    const status = await invoke<BundledModelStatus[]>("bundled_models_status");
    const eraser = status.find((s) => s.key === "eraser");
    if (eraser && !eraser.installed) {
      showToast("Install Object Eraser in Settings › System.", true);
      openSettingsAtModels();
      return;
    }
  } catch (err) {
    console.warn("bundled_models_status failed:", err);
  }

  eraseActive = true;
  historyFloor = Math.max(0, historyIndex);
  erasePending = [];
  eraseUndoneStrokes = [];
  eraseActiveStroke = null;

  closeExportModal();
  closeAllPresetDropups();
  originalFrame.classList.add("paint-active");
  originalModePill.textContent = "Paint to Erase";
  originalModePill.classList.remove("hidden");
  eraseBar.classList.remove("hidden");
  eraseCanvas.classList.remove("hidden");
  eraseBtn.classList.add("active-tool");
  flipHBtn.disabled = true;
  flipVBtn.disabled = true;

  if (hasCutoutResult && currentResultPath) {
    // Show raw un-transformed cutout so paint coordinates on Result match 1:1 with RGB underneath.
    await showResultFile(currentResultPath);
    resultFrame.classList.add("paint-active");
    resultModePill.textContent = "Paint to Erase";
    resultModePill.classList.remove("hidden");
    eraseResultCanvas.classList.remove("hidden");
  } else {
    eraseResultCanvas.classList.add("hidden");
  }

  positionEraseCanvas();
  updateEraseCursor();
  updateEraseButtons();
  setStatus("");
}

/** Leaves the eraser. Strokes that were not erased yet are dropped. */
function endErase() {
  eraseActive = false;
  historyFloor = 0;
  erasePending = [];
  eraseUndoneStrokes = [];
  eraseActiveStroke = null;
  originalFrame.classList.remove("paint-active");
  resultFrame.classList.remove("paint-active");
  originalModePill.classList.add("hidden");
  resultModePill.classList.add("hidden");
  eraseBar.classList.add("hidden");
  eraseCanvas.classList.add("hidden");
  eraseResultCanvas.classList.add("hidden");
  brushCursor.classList.add("hidden");
  eraseBtn.classList.remove("active-tool");
  const canTransform = !!currentResultPath && !touchupActive;
  flipHBtn.disabled = !canTransform;
  flipVBtn.disabled = !canTransform;
  redrawEraseOverlay();
  syncUndoRedoButtons();
  if (currentResultPath && hasResultEffects()) {
    void refreshResultPreview();
  }
}

async function applyErase() {
  if (!eraseActive || eraseBusy || erasePending.length === 0 || !currentImagePath) return;

  eraseBusy = true;
  updateEraseButtons();
  const strokes = erasePending;
  const sourceRgb = currentSourceRgbPath ?? currentImagePath;
  const activeCutout = hasCutoutResult ? currentResultPath : null;
  setStatus("Erasing\u2026");
  try {
    const res = await invoke<EraseBackendResult>("erase_objects", {
      path: sourceRgb,
      strokes,
      cutoutPath: activeCutout,
      model: modelSelect.value || null,
    });
    currentSourceRgbPath = res.rgbPath;
    if (res.cutoutPath) {
      currentResultPath = res.cutoutPath;
      hasCutoutResult = true;
      await showResultFile(res.cutoutPath);
      resultImg.classList.remove("hidden");
      resultPlaceholder.classList.add("hidden");
      eraseResultCanvas.classList.remove("hidden");
      resultFrame.classList.add("paint-active");
      resultModePill.textContent = "Paint to Erase";
      resultModePill.classList.remove("hidden");
      positionEraseCanvas();
      erasePending = [];
      eraseUndoneStrokes = [];
      redrawEraseOverlay();
      setResultActionsEnabled(true);
      commitWorkspaceSnapshot("Erase Object");
      setStatus(res.reCutEdges ? "Erased (edges updated)." : "Erased.", "success");
    } else {
      currentResultPath = res.rgbPath;
      hasCutoutResult = false;
      await showResultFile(res.rgbPath);
      resultImg.classList.remove("hidden");
      resultPlaceholder.classList.add("hidden");
      erasePending = [];
      eraseUndoneStrokes = [];
      redrawEraseOverlay();
      setResultActionsEnabled(true);
      commitWorkspaceSnapshot("Erase Object");
      setStatus("Erased.", "success");
    }
  } catch (err) {
    console.error("erase_objects failed:", err);
    showToast(readableError(err), true);
    setStatus("Erasing failed.", "error");
  } finally {
    eraseBusy = false;
    updateEraseButtons();
  }
}

function attachEraseCanvasHandlers(canvas: HTMLCanvasElement, refImg: HTMLImageElement) {
  canvas.addEventListener("pointerdown", (e) => {
    if (!eraseActive || eraseBusy || spacePanHeld || e.button !== 0) return;
    canvas.setPointerCapture(e.pointerId);

    const rect = canvas.getBoundingClientRect();
    const fx = (e.clientX - rect.left) / Math.max(1, rect.width);
    const fy = (e.clientY - rect.top) / Math.max(1, rect.height);
    const diameter = Number(eraseBrushSize.value);
    const radius = (diameter / 2 / zoom) * (currentImageWidth / Math.max(1, refImg.offsetWidth));

    eraseActiveStroke = { radius, points: [[fx * currentImageWidth, fy * currentImageHeight]] };
    eraseUndoneStrokes = [];
    redrawEraseOverlay();
    updateEraseButtons();
  });

  canvas.addEventListener("pointermove", (e) => {
    if (isPanningPreview || spacePanHeld) {
      brushCursor.classList.add("hidden");
      return;
    }
    brushCursor.classList.remove("hidden");
    brushCursor.style.left = `${e.clientX}px`;
    brushCursor.style.top = `${e.clientY}px`;

    if (!eraseActiveStroke || !canvas.hasPointerCapture(e.pointerId)) return;
    const rect = canvas.getBoundingClientRect();
    const fx = (e.clientX - rect.left) / Math.max(1, rect.width);
    const fy = (e.clientY - rect.top) / Math.max(1, rect.height);
    const ix = fx * currentImageWidth;
    const iy = fy * currentImageHeight;
    const last = eraseActiveStroke.points[eraseActiveStroke.points.length - 1];
    if (Math.hypot(ix - last[0], iy - last[1]) < 1.0) return;

    eraseActiveStroke.points.push([ix, iy]);
    redrawEraseOverlay();
  });

  const endStroke = () => {
    if (!eraseActiveStroke) return;
    erasePending.push(eraseActiveStroke);
    eraseUndoneStrokes = [];
    eraseActiveStroke = null;
    redrawEraseOverlay();
    updateEraseButtons();
  };

  canvas.addEventListener("pointerup", endStroke);
  canvas.addEventListener("pointercancel", endStroke);
  canvas.addEventListener("pointerleave", () => brushCursor.classList.add("hidden"));
}

attachEraseCanvasHandlers(eraseCanvas, originalImg);
attachEraseCanvasHandlers(eraseResultCanvas, resultImg);

eraseBrushSize.addEventListener("input", updateEraseCursor);
eraseClearBtn.addEventListener("click", clearEraseStrokes);
eraseApplyBtn.addEventListener("click", () => void applyErase());
eraseDoneBtn.addEventListener("click", () => {
  endErase();
  setStatus("");
});

eraseBtn.addEventListener("click", () => {
  if (eraseActive) endErase();
  else void startErase();
});

// Keyboard shortcuts while erasing: [ and ] change brush size, Enter applies.
window.addEventListener("keydown", (e) => {
  if (!eraseActive || e.ctrlKey || e.metaKey || e.altKey) return;
  const target = e.target as HTMLElement | null;
  if (target && (target.tagName === "TEXTAREA" || (target.tagName === "INPUT" && (target as HTMLInputElement).type !== "range"))) {
    return;
  }
  if (e.key === "Enter") {
    if (erasePending.length > 0 && !eraseBusy) {
      e.preventDefault();
      void applyErase();
    }
  } else if (e.key === "[" || e.key === "]") {
    const step = e.key === "]" ? 8 : -8;
    const min = Number(eraseBrushSize.min);
    const max = Number(eraseBrushSize.max);
    eraseBrushSize.value = String(Math.max(min, Math.min(max, Number(eraseBrushSize.value) + step)));
    updateEraseCursor();
  }
});

// ---------- Preview zoom & pan ----------
// Scroll wheel zooms both panes in sync; middle-click drag (and Space + drag)
// pans in every mode. When zoomed in, a Reset Zoom pill overlays the top-right
// corner of whichever pane (Original or Result) the cursor is hovering over.

let zoom = 1;
let panX = 0;
let panY = 0;
let spacePanHeld = false;
let isPanningPreview = false;
let hoveredPane: "original" | "result" = "result";
const MIN_ZOOM = 1;
const MAX_ZOOM = 16;

function syncZoomResetOverlays() {
  const zoomed = zoom > MIN_ZOOM + 1e-4;
  const label = `${Math.round(zoom * 100)}% \u00b7 Reset`;
  originalZoomResetBtn.textContent = label;
  resultZoomResetBtn.textContent = label;
  originalZoomResetBtn.classList.toggle("hidden", !zoomed || hoveredPane !== "original");
  resultZoomResetBtn.classList.toggle("hidden", !zoomed || hoveredPane !== "result");
}

window.addEventListener("keydown", (e) => {
  if (e.code !== "Space") return;
  const target = e.target as HTMLElement | null;
  if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT" || target.tagName === "BUTTON")) {
    return;
  }
  if (!workspace.classList.contains("hidden") && zoom > 1) {
    e.preventDefault();
    spacePanHeld = true;
    brushCursor.classList.add("hidden");
  }
});

window.addEventListener("keyup", (e) => {
  if (e.code === "Space") spacePanHeld = false;
});

window.addEventListener("blur", () => {
  spacePanHeld = false;
  isPanningPreview = false;
  originalFrame.classList.remove("panning");
  resultFrame.classList.remove("panning");
});

function applyZoom() {
  const t = `translate(${panX}px, ${panY}px) scale(${zoom})`;
  originalImg.style.transform = t;
  resultImg.style.transform = t;
  refineCanvas.style.transform = t;
  refineDropCanvas.style.transform = t;
  eraseCanvas.style.transform = t;
  eraseResultCanvas.style.transform = t;
  originalFrame.classList.toggle("zoomed", zoom > 1);
  resultFrame.classList.toggle("zoomed", zoom > 1);
  syncZoomResetOverlays();
}

function setZoom(next: number, anchorX = 0, anchorY = 0) {
  const clamped = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, next));
  if (clamped === zoom) return;
  // Keep the point under the cursor fixed while zooming.
  const ratio = clamped / zoom;
  panX = anchorX - (anchorX - panX) * ratio;
  panY = anchorY - (anchorY - panY) * ratio;
  zoom = clamped;
  if (zoom === 1) {
    panX = 0;
    panY = 0;
  }
  applyZoom();
}

function resetZoom() {
  zoom = 1;
  panX = 0;
  panY = 0;
  applyZoom();
}

function frameCenterOffset(frame: HTMLElement, e: MouseEvent | WheelEvent) {
  const rect = frame.getBoundingClientRect();
  return { x: e.clientX - rect.left - rect.width / 2, y: e.clientY - rect.top - rect.height / 2 };
}

for (const [paneName, frame] of [
  ["original", originalFrame],
  ["result", resultFrame],
] as const) {
  frame.addEventListener("mouseenter", () => {
    hoveredPane = paneName;
    syncZoomResetOverlays();
  });

  frame.addEventListener(
    "wheel",
    (e) => {
      e.preventDefault();
      hoveredPane = paneName;
      const { x, y } = frameCenterOffset(frame, e);
      setZoom(zoom * (e.deltaY < 0 ? 1.15 : 1 / 1.15), x, y);
    },
    { passive: false },
  );

  frame.addEventListener("dblclick", () => {
    if (!touchupActive && !eraseActive) resetZoom();
  });

  frame.addEventListener("auxclick", (e) => {
    if (e.button === 1) e.preventDefault();
  });

  let dragging = false;
  let startX = 0;
  let startY = 0;
  let startPanX = 0;
  let startPanY = 0;

  frame.addEventListener("mousedown", (e) => {
    if ((e.target as HTMLElement)?.closest?.(".zoom-reset-overlay")) return;
    if (e.button === 1) {
      e.preventDefault(); // prevent Windows middle-click autoscroll icon even at 100% zoom
      if (zoom <= 1) return;
    } else if (e.button === 0) {
      if (zoom <= 1) return;
      if ((touchupActive || eraseActive) && !spacePanHeld) return;
    } else {
      return;
    }
    dragging = true;
    isPanningPreview = true;
    startX = e.clientX;
    startY = e.clientY;
    startPanX = panX;
    startPanY = panY;
    brushCursor.classList.add("hidden");
    originalFrame.classList.add("panning");
    resultFrame.classList.add("panning");
    e.preventDefault();
  });

  window.addEventListener("mousemove", (e) => {
    if (!dragging) return;
    panX = startPanX + (e.clientX - startX);
    panY = startPanY + (e.clientY - startY);
    applyZoom();
  });

  window.addEventListener("mouseup", () => {
    if (!dragging) return;
    dragging = false;
    isPanningPreview = false;
    originalFrame.classList.remove("panning");
    resultFrame.classList.remove("panning");
  });
}

for (const btn of [originalZoomResetBtn, resultZoomResetBtn]) {
  btn.addEventListener("pointerdown", (e) => e.stopPropagation());
  btn.addEventListener("mousedown", (e) => e.stopPropagation());
  btn.addEventListener("click", (e) => {
    e.stopPropagation();
    resetZoom();
  });
}

// ---------- PhotoCraft integration (model-agnostic) ----------

interface PluginInstallStatus {
  state: "not_installed" | "update_available" | "installed";
  installedCount: number;
  totalCount: number;
  outdatedCount: number;
  liveRegistered: boolean;
  installedFolder: string | null;
  missingPlugins?: string[];
}

interface PhotoCraftStatus {
  state: "connected" | "auth_required" | "offline";
  port: number | null;
  source: string | null;
  documentName: string | null;
  documentWidth: number | null;
  documentHeight: number | null;
  activeLayerId: number | null;
  activeLayerName: string | null;
  exeFound: boolean;
  exePath: string | null;
  plugins: PluginInstallStatus;
}

interface PhotoCraftConfig {
  exePath: string | null;
  port: number;
  tokenFile: string | null;
  pluginsDir: string | null;
  minimizeToTray: boolean;
  hideSourceOnCutout: boolean;
  autoInstallMenuPlugins: boolean;
  onboardingCompleted: boolean;
}

interface PulledLayer {
  path: string;
  width: number;
  height: number;
  documentName: string;
  layerId: number;
  layerName: string;
}

interface ApplyResult {
  mode: string;
  documentName: string;
  layerName: string;
}

interface QuickRemoveResult {
  mode: string;
  documentName: string;
  layerName: string;
  modelLabel: string;
  elapsedMs: number;
  backend: string | null;
}

interface PluginInstallReport {
  folder: string;
  files: string[];
  liveInstalled: boolean;
  action: "installed" | "updated" | "reinstalled";
  plugins: PluginInstallStatus;
}

interface PluginUninstallReport {
  removedFiles: string[];
  folders: string[];
  liveUnregistered: number;
  plugins: PluginInstallStatus;
}

const DEFAULT_PLUGIN_STATUS: PluginInstallStatus = {
  state: "not_installed",
  installedCount: 0,
  totalCount: 3,
  outdatedCount: 0,
  liveRegistered: false,
  installedFolder: null,
  missingPlugins: ["Cutout: Mask", "Cutout: Cutout Layer", "Cutout: Open in Editor"],
};

const pcStatusPill = document.getElementById("pcStatusPill") as HTMLButtonElement;
const pcStatusPillText = document.getElementById("pcStatusPillText") as HTMLElement;
const pcSettingsStatus = document.getElementById("pcSettingsStatus") as HTMLElement;
const pcLaunchBtn = document.getElementById("pcLaunchBtn") as HTMLButtonElement;
const pcChooseExeBtn = document.getElementById("pcChooseExeBtn") as HTMLButtonElement;
const pcExePathLabel = document.getElementById("pcExePathLabel") as HTMLElement;
const pcPluginBadge = document.getElementById("pcPluginBadge") as HTMLElement;
const pcInstallPluginsBtn = document.getElementById("pcInstallPluginsBtn") as HTMLButtonElement;
const pcInstallPluginsDirBtn = document.getElementById("pcInstallPluginsDirBtn") as HTMLButtonElement;
const pcUninstallPluginsBtn = document.getElementById("pcUninstallPluginsBtn") as HTMLButtonElement;
const pcPluginInstallHint = document.getElementById("pcPluginInstallHint") as HTMLElement;
const pcMissingList = document.getElementById("pcMissingList") as HTMLElement;
const pcTrayToggle = document.getElementById("pcTrayToggle") as HTMLElement;
const pcHideSourceCheck = document.getElementById("pcHideSourceCheck") as HTMLInputElement;
const pcAutoInstallCheck = document.getElementById("pcAutoInstallCheck") as HTMLInputElement;
const pcPortInput = document.getElementById("pcPortInput") as HTMLInputElement;
const pcReconnectBtn = document.getElementById("pcReconnectBtn") as HTMLButtonElement;

const pcDropLabel = document.getElementById("pcDropLabel") as HTMLElement;
const pcDropPluginAlert = document.getElementById("pcDropPluginAlert") as HTMLElement;
const pcDropChooseBtn = document.getElementById("pcDropChooseBtn") as HTMLButtonElement;
const pcDropLaunchBtn = document.getElementById("pcDropLaunchBtn") as HTMLButtonElement;
const pcDropInstallPluginsBtn = document.getElementById("pcDropInstallPluginsBtn") as HTMLButtonElement;
const pcDropPullBtn = document.getElementById("pcDropPullBtn") as HTMLButtonElement;
const pcDropQuickMaskBtn = document.getElementById("pcDropQuickMaskBtn") as HTMLButtonElement;
const pcDropQuickCutoutBtn = document.getElementById("pcDropQuickCutoutBtn") as HTMLButtonElement;

const pcEditContext = document.getElementById("pcEditContext") as HTMLElement;
const pcEditTitle = document.getElementById("pcEditTitle") as HTMLElement;
const pcUnlinkBtn = document.getElementById("pcUnlinkBtn") as HTMLButtonElement;
const pcApplyMaskBtn = document.getElementById("pcApplyMaskBtn") as HTMLButtonElement;
const pcApplyCutoutBtn = document.getElementById("pcApplyCutoutBtn") as HTMLButtonElement;

// Welcome modal DOM refs
const welcomeOverlay = document.getElementById("welcomeOverlay") as HTMLElement;
const welcomeSkipBtn = document.getElementById("welcomeSkipBtn") as HTMLButtonElement;
const welcomeDoneBtn = document.getElementById("welcomeDoneBtn") as HTMLButtonElement;
const welcomeHwText = document.getElementById("welcomeHwText") as HTMLElement;
const welcomeModelGrid = document.getElementById("welcomeModelGrid") as HTMLElement;
const welcomeModelDlRow = document.getElementById("welcomeModelDlRow") as HTMLElement;
const welcomeModelDlText = document.getElementById("welcomeModelDlText") as HTMLElement;
const welcomeModelDlBtn = document.getElementById("welcomeModelDlBtn") as HTMLButtonElement;
const welcomePcBadge = document.getElementById("welcomePcBadge") as HTMLElement;
const welcomePcChooseBtn = document.getElementById("welcomePcChooseBtn") as HTMLButtonElement;
const welcomePcActionBtn = document.getElementById("welcomePcActionBtn") as HTMLButtonElement;
const welcomePcStatus = document.getElementById("welcomePcStatus") as HTMLElement;
const welcomeTrayToggle = document.getElementById("welcomeTrayToggle") as HTMLElement;
const welcomeThemeToggle = document.getElementById("welcomeThemeToggle") as HTMLElement;

let pcStatus: PhotoCraftStatus = {
  state: "offline",
  port: null,
  source: null,
  documentName: null,
  documentWidth: null,
  documentHeight: null,
  activeLayerId: null,
  activeLayerName: null,
  exeFound: false,
  exePath: null,
  plugins: { ...DEFAULT_PLUGIN_STATUS },
};
let pcConfig: PhotoCraftConfig = {
  exePath: null,
  port: 18492,
  tokenFile: null,
  pluginsDir: null,
  minimizeToTray: false,
  hideSourceOnCutout: true,
  autoInstallMenuPlugins: true,
  onboardingCompleted: false,
};
let pcSourceLayerId: number | null = null;
let pcSourceLayerName: string | null = null;
let pcSourceDocName: string | null = null;
let pcBusy = false;

function clearPhotoCraftLayerContext() {
  pcSourceLayerId = null;
  pcSourceLayerName = null;
  pcSourceDocName = null;
}

/** Shows the clear PhotoCraft pill + accent bar and enforces single-primary-CTA hierarchy when editing a passed layer. */
function syncPhotoCraftEditContext() {
  const linked = pcSourceLayerId !== null;
  workspace.classList.toggle("pc-linked", linked);
  pcEditContext.classList.toggle("hidden", !linked);
  fileNameEl.classList.toggle("hidden", linked);
  if (linked) {
    pcEditTitle.textContent = pcSourceDocName
      ? `${pcSourceDocName} \u203a ${pcSourceLayerName ?? "Layer"}`
      : (pcSourceLayerName ?? "Active layer");
    exportBtn.classList.remove("btn-primary");
    exportBtn.classList.add("btn-ghost");
    exportBtn.textContent = "Save Copy";
  } else {
    exportBtn.classList.remove("btn-ghost");
    exportBtn.classList.add("btn-primary");
    exportBtn.textContent = `Save ${FORMAT_LABELS[exportOptions.format]}`;
  }
}

function activePhotoCraftModelLabel(): string {
  const opt = modelSelect.options[modelSelect.selectedIndex];
  const text = opt?.textContent?.trim();
  return text || "";
}

function syncPhotoCraftApplyButtons(hasResult: boolean) {
  const show = pcStatus.state === "connected" || pcSourceLayerId !== null;
  pcApplyMaskBtn.classList.toggle("hidden", !show);
  pcApplyCutoutBtn.classList.toggle("hidden", !show);
  const canApply = hasResult && pcStatus.state === "connected" && !pcBusy;
  pcApplyMaskBtn.disabled = !canApply || !hasCutoutResult;
  pcApplyCutoutBtn.disabled = !canApply;
  pcApplyCutoutBtn.textContent = hasCutoutResult ? "Apply as Cutout" : "Apply as Layer";
}

function renderPhotoCraftPluginStatus(plugins: PluginInstallStatus | undefined, connected: boolean, hasExe: boolean) {
  const p = plugins ?? DEFAULT_PLUGIN_STATUS;
  const missing = p.missingPlugins ?? [];
  pcPluginBadge.classList.remove("not_installed", "update_available", "installed");
  pcPluginBadge.classList.add(p.state);

  if (p.state === "installed") {
    pcPluginBadge.textContent = p.liveRegistered ? "Installed \u00b7 Live" : "Installed";
    pcInstallPluginsBtn.textContent = "Reinstall Menu Plug-ins";
    pcInstallPluginsBtn.classList.remove("btn-attention", "btn-secondary", "btn-primary");
    pcInstallPluginsBtn.classList.add("btn-ghost");
    const loc = p.installedFolder
      ? `${p.installedFolder}${p.liveRegistered ? " (live)" : ""}`
      : "Filter \u203a Plug-ins";
    pcPluginInstallHint.textContent = `${p.totalCount} plug-ins up to date (${loc}).`;
    pcMissingList.classList.add("hidden");
  } else if (p.state === "update_available") {
    pcPluginBadge.textContent = missing.length > 0 ? `${missing.length} missing` : "Update available";
    pcInstallPluginsBtn.textContent = missing.length > 0 ? "Install Missing Plug-ins" : "Update Menu Plug-ins";
    pcInstallPluginsBtn.classList.remove("btn-ghost", "btn-primary", "btn-secondary");
    pcInstallPluginsBtn.classList.add("btn-attention");
    const detail =
      p.outdatedCount > 0
        ? `${p.outdatedCount} of ${p.totalCount} outdated`
        : `${p.installedCount} of ${p.totalCount} installed`;
    const loc = p.installedFolder ? ` in ${p.installedFolder}` : "";
    pcPluginInstallHint.textContent = `Update available (${detail}${loc}).`;
    if (missing.length > 0) {
      pcMissingList.textContent = `Missing: ${missing.join(", ")}`;
      pcMissingList.classList.remove("hidden");
    } else {
      pcMissingList.classList.add("hidden");
    }
  } else {
    pcPluginBadge.textContent = "Missing";
    pcInstallPluginsBtn.textContent = "Install Menu Plug-ins";
    pcInstallPluginsBtn.classList.remove("btn-primary", "btn-secondary");
    pcInstallPluginsBtn.classList.toggle("btn-attention", connected || hasExe);
    pcInstallPluginsBtn.classList.toggle("btn-ghost", !(connected || hasExe));
    pcPluginInstallHint.textContent =
      "Mask, Cutout Layer, and Open in Editor (Filter \u203a Plug-ins).";
    if (missing.length > 0) {
      pcMissingList.textContent = `Missing: ${missing.join(", ")}`;
      pcMissingList.classList.remove("hidden");
    } else {
      pcMissingList.classList.add("hidden");
    }
  }

  const showPluginAlert = (connected || hasExe) && p.state !== "installed";
  pcDropPluginAlert.classList.toggle("hidden", !showPluginAlert);
  pcDropPluginAlert.textContent = p.state === "update_available" && missing.length === 0 ? "Update available" : "Plug-ins missing";
  pcDropInstallPluginsBtn.classList.toggle("hidden", !showPluginAlert);
  pcDropInstallPluginsBtn.textContent = p.state === "update_available" && missing.length === 0 ? "Update Plug-ins" : "Install Plug-ins";
  pcDropInstallPluginsBtn.disabled = pcBusy;
  const hasInstalledPlugins = p.installedCount > 0 || !!p.installedFolder || p.liveRegistered;
  pcUninstallPluginsBtn.disabled = pcBusy || !hasInstalledPlugins;

  renderWelcomePhotoCraft();
}

function renderPhotoCraftStatus(status: PhotoCraftStatus) {
  pcStatus = { ...status, plugins: status.plugins ?? { ...DEFAULT_PLUGIN_STATUS } };
  pcStatusPill.classList.remove("connected", "auth_required", "offline", "plugins_missing");
  pcStatusPill.classList.add(status.state);

  const connected = status.state === "connected";
  const hasDoc = connected && !!status.documentName;
  const hasExe = !!(status.exePath || pcConfig.exePath);
  const pluginsMissing = (connected || hasExe) && pcStatus.plugins.state !== "installed";
  const modelTag = activePhotoCraftModelLabel();

  if (pluginsMissing) {
    pcStatusPill.classList.add("plugins_missing");
  }

  if (connected) {
    const docSummary = status.documentName
      ? `${status.documentName}${status.activeLayerName ? ` \u00b7 ${status.activeLayerName}` : ""}`
      : "No document open";
    if (pluginsMissing) {
      pcStatusPillText.textContent =
        pcStatus.plugins.state === "update_available" && !(pcStatus.plugins.missingPlugins?.length)
          ? "PhotoCraft: Update plug-ins"
          : "PhotoCraft: Plug-ins missing";
    } else {
      pcStatusPillText.textContent = status.documentName
        ? `PhotoCraft: ${status.activeLayerName || status.documentName}`
        : "PhotoCraft: Connected";
    }
    pcSettingsStatus.textContent = `Connected on 127.0.0.1:${status.port} (${status.source ?? "control"}) \u00b7 ${docSummary}`;
    pcDropLabel.textContent = status.documentName
      ? `PhotoCraft connected \u00b7 ${docSummary}${modelTag ? ` \u00b7 Model: ${modelTag}` : ""}`
      : "PhotoCraft connected. Open an image in PhotoCraft to pull or cut out.";
  } else if (status.state === "auth_required") {
    pcStatusPillText.textContent = "PhotoCraft: Token needed";
    pcSettingsStatus.textContent = `PhotoCraft is listening on port ${status.port}, but the control token didn't match. Launch PhotoCraft from PhotoCraft Cutout or enable AI agents in PhotoCraft preferences.`;
    pcDropLabel.textContent = "PhotoCraft found. Launch via PhotoCraft Cutout to pair.";
  } else {
    pcStatusPillText.textContent = pluginsMissing ? "PhotoCraft: Plug-ins missing" : "PhotoCraft: Offline";
    pcSettingsStatus.textContent =
      "PhotoCraft is not connected. Select photocraft.exe and click Launch PhotoCraft, or enable AI Integrations in PhotoCraft.";
    pcDropLabel.textContent = hasExe
      ? "PhotoCraft companion"
      : "PhotoCraft companion. Select photocraft.exe to get started.";
  }

  pcDropChooseBtn.classList.toggle("hidden", connected || hasExe);
  pcDropLaunchBtn.classList.toggle("hidden", connected);
  pcDropPullBtn.classList.toggle("hidden", !connected);
  pcDropQuickMaskBtn.classList.toggle("hidden", !connected);
  pcDropQuickCutoutBtn.classList.toggle("hidden", !connected);

  pcDropPullBtn.disabled = !hasDoc || pcBusy;
  pcDropQuickMaskBtn.disabled = !hasDoc || pcBusy;
  pcDropQuickCutoutBtn.disabled = !hasDoc || pcBusy;

  if (status.exePath) {
    pcExePathLabel.textContent = status.exePath;
    pcExePathLabel.title = status.exePath;
  } else if (pcConfig.exePath) {
    pcExePathLabel.textContent = pcConfig.exePath;
    pcExePathLabel.title = pcConfig.exePath;
  } else {
    pcExePathLabel.textContent = "Not found. Click Choose photocraft.exe\u2026";
    pcExePathLabel.title = "";
  }

  renderPhotoCraftPluginStatus(pcStatus.plugins, connected, hasExe);
  syncPhotoCraftApplyButtons(!!currentResultPath);
}

function syncTrayToggles(minimizeToTray: boolean) {
  const mode = minimizeToTray ? "tray" : "exit";
  for (const btn of pcTrayToggle.querySelectorAll<HTMLButtonElement>(".theme-option")) {
    btn.classList.toggle("active", btn.dataset.pcTray === mode);
  }
  for (const btn of welcomeTrayToggle.querySelectorAll<HTMLButtonElement>(".theme-option")) {
    btn.classList.toggle("active", btn.dataset.welcomeTray === mode);
  }
}

function renderPhotoCraftConfig(cfg: PhotoCraftConfig) {
  pcConfig = {
    ...pcConfig,
    ...cfg,
    minimizeToTray: cfg.minimizeToTray === true,
    onboardingCompleted: cfg.onboardingCompleted === true,
  };
  syncTrayToggles(pcConfig.minimizeToTray);
  pcHideSourceCheck.checked = pcConfig.hideSourceOnCutout;
  pcAutoInstallCheck.checked = pcConfig.autoInstallMenuPlugins;
  pcPortInput.value = String(pcConfig.port || 18492);
  if (pcConfig.exePath) {
    pcExePathLabel.textContent = pcConfig.exePath;
    pcExePathLabel.title = pcConfig.exePath;
  }
  renderWelcomePhotoCraft();
}

async function savePhotoCraftConfigPatch(patch: Partial<PhotoCraftConfig>) {
  const next: PhotoCraftConfig = { ...pcConfig, ...patch };
  try {
    const saved = await invoke<PhotoCraftConfig>("photocraft_set_config", { config: next });
    renderPhotoCraftConfig(saved);
  } catch (err) {
    showToast(readableError(err), true);
  }
}

async function launchPhotoCraftFlow() {
  try {
    await invoke<string>("photocraft_launch", { exeOverride: null });
    showToast("Launching PhotoCraft\u2026");
  } catch (err) {
    const msg = readableError(err);
    showToast(msg, true);
    openSettingsModal("photocraft");
  }
}

async function installPhotoCraftPlugins(targetDir: string | null = null) {
  try {
    const report = await invoke<PluginInstallReport>("photocraft_install_plugins", { targetDir });
    const verb =
      report.action === "updated"
        ? "Updated"
        : report.action === "reinstalled"
          ? "Reinstalled"
          : "Installed";
    pcStatus = { ...pcStatus, plugins: report.plugins };
    renderPhotoCraftStatus(pcStatus);
    const liveMsg = report.liveInstalled
      ? "Registered live in PhotoCraft under Filter \u203a Plug-ins."
      : "In PhotoCraft, point Edit \u203a Preferences \u203a Plug-ins \u203a Additional Plug-ins Folder to that directory.";
    pcPluginInstallHint.textContent = `${verb} ${report.files.join(", ")} in ${report.folder}. ${liveMsg}`;
    showToast(
      report.liveInstalled
        ? `${verb} PhotoCraft menu plug-ins.`
        : `${verb} ${report.files.length} plug-ins in ${report.folder}`,
    );
  } catch (err) {
    showToast(readableError(err), true);
  }
}

async function uninstallPhotoCraftPlugins() {
  if (pcBusy) return;
  pcBusy = true;
  pcUninstallPluginsBtn.disabled = true;
  pcInstallPluginsBtn.disabled = true;
  pcInstallPluginsDirBtn.disabled = true;
  try {
    const report = await invoke<PluginUninstallReport>("photocraft_uninstall_plugins");
    pcConfig.autoInstallMenuPlugins = false;
    pcConfig.pluginsDir = null;
    pcAutoInstallCheck.checked = false;
    pcStatus = { ...pcStatus, plugins: report.plugins };
    const parts: string[] = [];
    if (report.removedFiles.length > 0) {
      parts.push(`removed ${report.removedFiles.length} file${report.removedFiles.length === 1 ? "" : "s"}`);
    }
    if (report.liveUnregistered > 0) {
      parts.push(`unregistered ${report.liveUnregistered} live plug-in${report.liveUnregistered === 1 ? "" : "s"} from PhotoCraft`);
    }
    const summary =
      parts.length > 0
        ? `Uninstalled PhotoCraft menu plug-ins (${parts.join(" and ")}). Auto-install turned off so they stay removed.`
        : "No PhotoCraft menu plug-in files were found to remove. Auto-install turned off.";
    pcBusy = false;
    pcInstallPluginsBtn.disabled = false;
    pcInstallPluginsDirBtn.disabled = false;
    renderPhotoCraftStatus(pcStatus);
    pcPluginInstallHint.textContent = summary;
    showToast(parts.length > 0 ? "Uninstalled PhotoCraft menu plug-ins." : "No PhotoCraft menu plug-ins were installed.");
  } catch (err) {
    pcBusy = false;
    pcInstallPluginsBtn.disabled = false;
    pcInstallPluginsDirBtn.disabled = false;
    renderPhotoCraftStatus(pcStatus);
    showToast(readableError(err), true);
  }
}

async function pullFromPhotoCraft(autoRunRemoval: boolean) {
  if (pcBusy || isProcessing) return;
  pcBusy = true;
  renderPhotoCraftStatus(pcStatus);
  try {
    const pulled = await invoke<PulledLayer>("photocraft_pull_layer");
    await loadImageFromPath(pulled.path);
    pcSourceLayerId = pulled.layerId;
    pcSourceLayerName = pulled.layerName;
    pcSourceDocName = pulled.documentName;
    currentSourceName = `${pulled.documentName} - ${pulled.layerName}`;
    fileNameEl.textContent = `${pulled.layerName} (${pulled.documentName})`;
    syncPhotoCraftEditContext();
    syncPhotoCraftApplyButtons(!!currentResultPath);
    if (autoRunRemoval) {
      removeBgBtn.click();
    } else {
      setStatus("");
    }
  } catch (err) {
    showToast(readableError(err), true);
    setStatus("Couldn't pull layer from PhotoCraft.", "error");
  } finally {
    pcBusy = false;
    renderPhotoCraftStatus(pcStatus);
  }
}

async function applyCurrentResultToPhotoCraft(mode: "mask" | "cutout") {
  if (!currentResultPath || pcBusy) return;
  pcBusy = true;
  syncPhotoCraftApplyButtons(!!currentResultPath);
  setStatus(mode === "mask" ? "Applying Layer Mask in PhotoCraft\u2026" : "Sending Cutout Layer to PhotoCraft\u2026");
  try {
    const res = await invoke<ApplyResult>("photocraft_apply_result", {
      resultPath: currentResultPath,
      mode,
      sourceLayerId: pcSourceLayerId,
      sourceLayerName: pcSourceLayerName,
      ...effectParams(),
    });
    const label = res.mode === "mask" ? "Applied Layer Mask" : "Created Cutout Layer";
    setStatus(`${label} on "${res.layerName}" in ${res.documentName}.`, "success");
    showToast(`${label} in PhotoCraft.`);
  } catch (err) {
    showToast(readableError(err), true);
    setStatus("Couldn't send result to PhotoCraft.", "error");
  } finally {
    pcBusy = false;
    syncPhotoCraftApplyButtons(!!currentResultPath);
  }
}

async function runQuickPhotoCraftRemove(mode: "mask" | "cutout") {
  if (pcBusy || isProcessing) return;
  pcBusy = true;
  renderPhotoCraftStatus(pcStatus);
  const activeModel = modelSelect.value || null;
  showToast(
    mode === "mask"
      ? "PhotoCraft: removing background (Layer Mask)\u2026"
      : "PhotoCraft: removing background (Cutout Layer)\u2026",
  );
  try {
    const res = await invoke<QuickRemoveResult>("photocraft_quick_remove", {
      mode,
      model: activeModel,
    });
    const label = res.mode === "mask" ? "Applied Layer Mask" : "Created Cutout Layer";
    const secs = (res.elapsedMs / 1000).toFixed(1);
    const via = res.backend ? ` \u00b7 ${res.backend}` : "";
    showToast(`${label} on "${res.layerName}" (${res.modelLabel}, ${secs}s${via})`);
  } catch (err) {
    showToast(readableError(err), true);
  } finally {
    pcBusy = false;
    renderPhotoCraftStatus(pcStatus);
  }
}

async function choosePhotoCraftExe() {
  try {
    const picked = await open({
      multiple: false,
      title: "Select PhotoCraft executable",
      filters: [
        { name: "PhotoCraft executable", extensions: ["exe", "app"] },
        { name: "All files", extensions: ["*"] },
      ],
    });
    if (typeof picked === "string" && picked) {
      await savePhotoCraftConfigPatch({ exePath: picked });
      const status = await invoke<PhotoCraftStatus>("photocraft_status");
      renderPhotoCraftStatus(status);
      showToast(`PhotoCraft path saved: ${fileNameOf(picked)}`);
    }
  } catch (err) {
    console.error("choose photocraft executable failed:", err);
    showToast(readableError(err), true);
  }
}

// ---------- First-launch Welcome modal ----------

let welcomeSelectedModel: string = "best";
let welcomeMinimizeToTray = false;

function renderWelcomeModelState() {
  const rec = getHardwareRecommendation();
  welcomeHwText.textContent = rec.hwPillText;

  const statusByKey = new Map(bundledStatus.map((s) => [s.key, s]));
  const cutoutItems = MODEL_CATALOG.filter((m) => m.group === "cutout");
  welcomeModelGrid.innerHTML = "";

  for (const item of cutoutItems) {
    const s = statusByKey.get(item.key);
    const installed = s ? s.installed : item.key === "fast";
    const selected = welcomeSelectedModel === item.key;

    const tile = document.createElement("button");
    tile.type = "button";
    tile.className = selected ? "welcome-model-tile selected" : "welcome-model-tile";
    tile.setAttribute("role", "radio");
    tile.setAttribute("aria-checked", selected ? "true" : "false");

    const head = document.createElement("div");
    head.className = "welcome-model-tile-head";
    const title = document.createElement("span");
    title.className = "welcome-model-tile-title";
    title.textContent = item.shortTitle;
    const size = document.createElement("span");
    size.className = "model-dl-size";
    size.textContent = item.sizeLabel;
    head.append(title, size);

    const sub = document.createElement("span");
    sub.className = "welcome-model-tile-sub";
    sub.textContent = item.sublabel;

    const meta = document.createElement("div");
    meta.className = "welcome-model-tile-meta";
    if (item.key === rec.key) {
      const recPill = document.createElement("span");
      recPill.className = "model-pill recommended";
      recPill.textContent = "Recommended";
      meta.appendChild(recPill);
    }
    if (!installed) {
      const needPill = document.createElement("span");
      needPill.className = "model-pill bundled";
      needPill.textContent = "Download";
      meta.appendChild(needPill);
    }

    tile.append(head, sub, meta);
    tile.addEventListener("click", () => {
      welcomeSelectedModel = item.key;
      renderWelcomeModelState();
    });
    welcomeModelGrid.appendChild(tile);
  }

  const selStatus = statusByKey.get(welcomeSelectedModel);
  const selItem = cutoutItems.find((m) => m.key === welcomeSelectedModel);
  const isDownloadingThis = downloadingKey === welcomeSelectedModel;
  const needsDownload = selStatus ? !selStatus.installed : false;

  if (isDownloadingThis) {
    welcomeModelDlRow.classList.remove("hidden");
    const p = downloadProgress;
    welcomeModelDlText.textContent =
      !p || p.phase === "starting"
        ? `Downloading ${selItem?.shortTitle ?? welcomeSelectedModel}\u2026`
        : p.phase === "verifying"
          ? "Verifying SHA-256\u2026"
          : `Downloading ${selItem?.shortTitle ?? welcomeSelectedModel}: ${megabytes(p.downloaded)} / ${megabytes(p.total)} MB`;
    welcomeModelDlBtn.textContent = "Cancel";
    welcomeModelDlBtn.classList.remove("btn-secondary", "btn-primary");
    welcomeModelDlBtn.classList.add("btn-cancel");
    welcomeModelDlBtn.disabled = false;
  } else if (needsDownload) {
    welcomeModelDlRow.classList.remove("hidden");
    welcomeModelDlText.textContent = `${selItem?.fullLabel ?? welcomeSelectedModel} (${selItem?.sizeLabel ?? ""}) isn't downloaded yet.`;
    welcomeModelDlBtn.textContent = "Download Now";
    welcomeModelDlBtn.classList.remove("btn-cancel", "btn-primary");
    welcomeModelDlBtn.classList.add("btn-secondary");
    welcomeModelDlBtn.disabled = downloadingKey !== null;
  } else {
    welcomeModelDlRow.classList.add("hidden");
  }
}

function renderWelcomePhotoCraft() {
  const connected = pcStatus.state === "connected";
  const hasExe = !!(pcStatus.exePath || pcConfig.exePath);
  const p = pcStatus.plugins ?? DEFAULT_PLUGIN_STATUS;
  const missing = p.missingPlugins ?? [];

  welcomePcBadge.classList.remove("not_installed", "update_available", "installed");

  if (p.state === "installed" && (connected || hasExe)) {
    welcomePcBadge.classList.add("installed");
    welcomePcBadge.textContent = connected ? "Connected \u00b7 Plug-ins ready" : "Plug-ins installed";
    welcomePcActionBtn.classList.add("hidden");
    welcomePcStatus.classList.remove("hidden");
    welcomePcStatus.textContent = pcStatus.exePath
      ? `Detected ${fileNameOf(pcStatus.exePath)}. All ${p.totalCount} menu plug-ins are installed.`
      : `All ${p.totalCount} PhotoCraft menu plug-ins are installed.`;
  } else if (connected || hasExe) {
    welcomePcBadge.classList.add(p.state === "update_available" ? "update_available" : "not_installed");
    welcomePcBadge.textContent = p.state === "update_available" && missing.length === 0 ? "Update available" : "Plug-ins missing";
    welcomePcActionBtn.classList.remove("hidden");
    welcomePcActionBtn.classList.remove("btn-primary", "btn-secondary");
    welcomePcActionBtn.classList.add("btn-attention");
    welcomePcActionBtn.textContent = p.state === "update_available" && missing.length === 0 ? "Update Plug-ins" : "Install Plug-ins";
    welcomePcActionBtn.disabled = pcBusy;
    const exeLabel = pcStatus.exePath || pcConfig.exePath ? fileNameOf((pcStatus.exePath || pcConfig.exePath)!) : "PhotoCraft";
    welcomePcStatus.classList.remove("hidden");
    welcomePcStatus.textContent =
      missing.length > 0
        ? `Found ${exeLabel}. Missing: ${missing.join(", ")}.`
        : `Found ${exeLabel}. Install the menu plug-ins to remove backgrounds directly from Filter \u203a Plug-ins.`;
  } else {
    welcomePcBadge.classList.add("not_installed");
    welcomePcBadge.textContent = "Not detected";
    welcomePcActionBtn.classList.add("hidden");
    welcomePcStatus.classList.add("hidden");
    welcomePcStatus.textContent = "";
  }
}

function syncWelcomeThemeButtons() {
  const choice = loadStoredTheme();
  for (const btn of welcomeThemeToggle.querySelectorAll<HTMLButtonElement>(".theme-option")) {
    btn.classList.toggle("active", !activeTheme && btn.dataset.welcomeTheme === choice);
  }
}

function openWelcomeModal(useCurrentModel = false) {
  const rec = getHardwareRecommendation();
  welcomeSelectedModel = useCurrentModel && currentModelKey ? currentModelKey : rec.key;
  welcomeMinimizeToTray = pcConfig.minimizeToTray;
  syncTrayToggles(welcomeMinimizeToTray);
  syncWelcomeThemeButtons();
  renderWelcomeModelState();
  renderWelcomePhotoCraft();
  welcomeOverlay.classList.remove("hidden");
}

async function dismissWelcomeModal(applyChoices: boolean) {
  welcomeOverlay.classList.add("hidden");
  if (applyChoices) {
    // Apply chosen default model if it's available locally.
    if (modelOptions.some((m) => m.key === welcomeSelectedModel)) {
      currentModelKey = welcomeSelectedModel;
      modelSelect.value = welcomeSelectedModel;
      window.localStorage.setItem(MODEL_STORAGE_KEY, welcomeSelectedModel);
      syncRemoveBgModelTip();
    }
    await savePhotoCraftConfigPatch({
      minimizeToTray: welcomeMinimizeToTray,
      onboardingCompleted: true,
    });
  } else {
    await savePhotoCraftConfigPatch({ onboardingCompleted: true });
  }
}

welcomeSkipBtn.addEventListener("click", () => void dismissWelcomeModal(false));
welcomeDoneBtn.addEventListener("click", () => void dismissWelcomeModal(true));
welcomeOverlay.addEventListener("click", (e) => {
  if (e.target === welcomeOverlay) void dismissWelcomeModal(false);
});
welcomePcChooseBtn.addEventListener("click", () => void choosePhotoCraftExe());
welcomePcActionBtn.addEventListener("click", () => void installPhotoCraftPlugins(null));
welcomeModelDlBtn.addEventListener("click", () => {
  if (downloadingKey === welcomeSelectedModel) {
    void invoke("cancel_model_download");
  } else if (!downloadingKey) {
    void startModelDownload(welcomeSelectedModel);
  }
});
welcomeTrayToggle.addEventListener("click", (e) => {
  const btn = (e.target as HTMLElement).closest<HTMLButtonElement>(".theme-option");
  const mode = btn?.dataset.welcomeTray;
  if (mode !== "exit" && mode !== "tray") return;
  welcomeMinimizeToTray = mode === "tray";
  syncTrayToggles(welcomeMinimizeToTray);
});
welcomeThemeToggle.addEventListener("click", (e) => {
  const btn = (e.target as HTMLElement).closest<HTMLButtonElement>(".theme-option");
  const choice = btn?.dataset.welcomeTheme as ThemeChoice | undefined;
  if (choice !== "dark" && choice !== "light" && choice !== "system") return;
  applyTheme(choice);
  window.localStorage.setItem(THEME_STORAGE_KEY, choice);
  if (activeTheme) leaveCustomTheme();
  syncWelcomeThemeButtons();
});

pcStatusPill.addEventListener("click", () => {
  openSettingsModal("photocraft");
});

pcUnlinkBtn.addEventListener("click", () => {
  clearPhotoCraftLayerContext();
  syncPhotoCraftEditContext();
  syncPhotoCraftApplyButtons(!!currentResultPath);
  showToast("Unlinked from PhotoCraft.");
});

pcLaunchBtn.addEventListener("click", () => void launchPhotoCraftFlow());
pcDropChooseBtn.addEventListener("click", () => void choosePhotoCraftExe());
pcDropLaunchBtn.addEventListener("click", () => void launchPhotoCraftFlow());
pcDropInstallPluginsBtn.addEventListener("click", () => void installPhotoCraftPlugins(null));
pcDropPullBtn.addEventListener("click", () => void pullFromPhotoCraft(false));
pcDropQuickMaskBtn.addEventListener("click", () => void runQuickPhotoCraftRemove("mask"));
pcDropQuickCutoutBtn.addEventListener("click", () => void runQuickPhotoCraftRemove("cutout"));
pcApplyMaskBtn.addEventListener("click", () => void applyCurrentResultToPhotoCraft("mask"));
pcApplyCutoutBtn.addEventListener("click", () => void applyCurrentResultToPhotoCraft("cutout"));
pcChooseExeBtn.addEventListener("click", () => void choosePhotoCraftExe());

modelSelect.addEventListener("change", () => {
  if (pcStatus.state === "connected") renderPhotoCraftStatus(pcStatus);
});

pcInstallPluginsBtn.addEventListener("click", () => void installPhotoCraftPlugins(null));
pcInstallPluginsDirBtn.addEventListener("click", async () => {
  try {
    const picked = await open({
      directory: true,
      multiple: false,
      title: "Choose PhotoCraft Plug-ins folder",
    });
    if (typeof picked === "string" && picked) {
      await installPhotoCraftPlugins(picked);
    }
  } catch (err) {
    console.error("choose plugins folder failed:", err);
    showToast(readableError(err), true);
  }
});
pcUninstallPluginsBtn.addEventListener("click", () => void uninstallPhotoCraftPlugins());

pcTrayToggle.addEventListener("click", (e) => {
  const btn = (e.target as HTMLElement).closest<HTMLButtonElement>(".theme-option");
  const mode = btn?.dataset.pcTray;
  if (mode !== "exit" && mode !== "tray") return;
  const minimizeToTray = mode === "tray";
  syncTrayToggles(minimizeToTray);
  void savePhotoCraftConfigPatch({ minimizeToTray });
});
pcHideSourceCheck.addEventListener("change", () => {
  void savePhotoCraftConfigPatch({ hideSourceOnCutout: pcHideSourceCheck.checked });
});
pcAutoInstallCheck.addEventListener("change", () => {
  void savePhotoCraftConfigPatch({ autoInstallMenuPlugins: pcAutoInstallCheck.checked });
});
pcPortInput.addEventListener("change", () => {
  const port = Math.max(1024, Math.min(65535, Number(pcPortInput.value) || 18492));
  pcPortInput.value = String(port);
  void savePhotoCraftConfigPatch({ port });
});
pcReconnectBtn.addEventListener("click", async () => {
  if (pcReconnectBtn.disabled) return;
  pcReconnectBtn.disabled = true;
  pcReconnectBtn.textContent = "Checking\u2026";
  try {
    const status = await invoke<PhotoCraftStatus>("photocraft_status");
    renderPhotoCraftStatus(status);
    if (status.state === "connected") {
      showToast("PhotoCraft connected.");
    } else if (status.state === "auth_required") {
      showToast("PhotoCraft needs a matching control token.", true);
    } else {
      showToast("PhotoCraft is offline.");
    }
  } catch (err) {
    showToast(readableError(err), true);
  } finally {
    pcReconnectBtn.disabled = false;
    pcReconnectBtn.textContent = "Refresh";
  }
});

void listen<PhotoCraftStatus>("photocraft-status", (event) => {
  renderPhotoCraftStatus(event.payload);
});

void listen<{ action: "mask" | "cutout" | "editor" }>("photocraft-menu-trigger", (event) => {
  const action = event.payload.action;
  if (action === "editor") {
    void pullFromPhotoCraft(true);
  } else if (action === "mask" || action === "cutout") {
    void runQuickPhotoCraftRemove(action);
  }
});

// ---------- Video Mode (MP4 -> Single-Subject Transparent Animated WebP) ----------
// Standalone workflow: hides PhotoCraft integration while a video clip is open.

interface LoadedVideoInfo {
  path: string;
  fileName: string;
  fileSize: number;
}

interface AnimationProbe {
  isAnimated: boolean;
  format: string;
}

interface LoadedAnimationInfo {
  sessionId: string;
  path: string;
  fileName: string;
  fileSize: number;
  format: string;
  width: number;
  height: number;
  frameCount: number;
  durationSec: number;
  sourceFps: number;
  frameTimesMs: number[];
  previewPaths: string[];
}

interface VideoPromptPoint {
  x: number;
  y: number;
  label: 1 | 0; // 1 = keep, 0 = exclude
}

interface VideoMaskPreview {
  maskPath: string;
  width: number;
  height: number;
  iou: number;
  coverage: number;
  backend: string;
}

interface VideoTrackResult {
  resultPath: string;
  width: number;
  height: number;
  frameCount: number;
  fileSize: number;
  elapsedMs: number;
  backend: string;
}

interface VideoProgressEvent {
  phase: "tracking" | "encoding";
  current: number;
  total: number;
  backend: string;
}

const originalVideo = document.getElementById("originalVideo") as HTMLVideoElement;
const videoMaskOverlay = document.getElementById("videoMaskOverlay") as HTMLImageElement;
const videoPointsCanvas = document.getElementById("videoPointsCanvas") as HTMLCanvasElement;
const videoBar = document.getElementById("videoBar") as HTMLElement;
const videoPlayBtn = document.getElementById("videoPlayBtn") as HTMLButtonElement;
const videoPlayIcon = document.getElementById("videoPlayIcon") as HTMLElement;
const videoPauseIcon = document.getElementById("videoPauseIcon") as HTMLElement;
const videoTimeText = document.getElementById("videoTimeText") as HTMLElement;
const videoScrubSlider = document.getElementById("videoScrubSlider") as HTMLInputElement;
const videoTrimRange = document.getElementById("videoTrimRange") as HTMLElement;
const videoSetInBtn = document.getElementById("videoSetInBtn") as HTMLButtonElement;
const videoSetOutBtn = document.getElementById("videoSetOutBtn") as HTMLButtonElement;
const videoResetTrimBtn = document.getElementById("videoResetTrimBtn") as HTMLButtonElement;
const videoInVal = document.getElementById("videoInVal") as HTMLElement;
const videoOutVal = document.getElementById("videoOutVal") as HTMLElement;
const videoClearPointsBtn = document.getElementById("videoClearPointsBtn") as HTMLButtonElement;
const videoDownloadModelBtn = document.getElementById("videoDownloadModelBtn") as HTMLButtonElement;
const videoFpsSelect = document.getElementById("videoFpsSelect") as HTMLSelectElement;
const videoMaxSizeSelect = document.getElementById("videoMaxSizeSelect") as HTMLSelectElement;
const videoQualitySlider = document.getElementById("videoQualitySlider") as HTMLInputElement;
const videoQualityVal = document.getElementById("videoQualityVal") as HTMLElement;
const videoLoopCheck = document.getElementById("videoLoopCheck") as HTMLInputElement;
const videoAutoCropCheck = document.getElementById("videoAutoCropCheck") as HTMLInputElement;

let videoMode = false;
let videoPath: string | null = null;
let videoAssetUrl: string | null = null;
let videoBlobUrl: string | null = null;
let videoSourceBuffer: ArrayBuffer | null = null;
let videoDuration = 0;
let videoTrimStart = 0;
let videoTrimEnd = 0;
let videoPoints: VideoPromptPoint[] = [];
let videoPointHistory: VideoPromptPoint[][] = [[]];
let videoPointHistoryIndex = 0;
let videoPreviewBusy = false;
let videoPreviewSeq = 0;
let videoResultPath: string | null = null;
let videoCancelRequested = false;

// Animated GIF / WebP playback state (active when animSessionId !== null).
let animSessionId: string | null = null;
let animWidth = 0;
let animHeight = 0;
let animFrameTimesMs: number[] = [];
let animPreviewUrls: string[] = [];
let animPreloadedImgs: HTMLImageElement[] = [];
let animCurrentTime = 0;
let animCurrentIndex = 0;
let animPlaying = false;
let animRafId: number | null = null;
let animLastTickMs = 0;

function isVideoTrackerInstalled(): boolean {
  return bundledStatus.some((s) => s.key === "video-tracker" && s.installed);
}

function formatSec(sec: number): string {
  return `${Math.max(0, sec).toFixed(1)}s`;
}

function mimeForVideoPath(path: string): string {
  const ext = extOf(path);
  if (ext === "webm") return "video/webm";
  if (ext === "mov") return "video/quicktime";
  return "video/mp4";
}

function getActiveMediaTime(): number {
  return animSessionId ? animCurrentTime : (originalVideo.currentTime || 0);
}

function findAnimFrameIndexAt(sec: number): number {
  if (animFrameTimesMs.length <= 1) return 0;
  const ms = Math.max(0, sec * 1000);
  let idx = 0;
  for (let i = 0; i < animFrameTimesMs.length; i++) {
    if (animFrameTimesMs[i] <= ms + 0.5) idx = i;
    else break;
  }
  return idx;
}

function showAnimFrameAtTime(sec: number) {
  if (!animSessionId || animPreviewUrls.length === 0) return;
  const clamped = Math.max(0, Math.min(videoDuration, sec));
  animCurrentTime = clamped;
  const idx = findAnimFrameIndexAt(clamped);
  if (idx !== animCurrentIndex || !originalImg.src) {
    animCurrentIndex = idx;
    originalImg.src = animPreviewUrls[idx];
  }
  videoScrubSlider.value = String(clamped);
  syncVideoTrimUi();
}

function pauseActiveMedia() {
  if (animSessionId) {
    animPlaying = false;
    if (animRafId !== null) {
      window.cancelAnimationFrame(animRafId);
      animRafId = null;
    }
    videoPlayIcon.classList.remove("hidden");
    videoPauseIcon.classList.add("hidden");
  } else {
    originalVideo.pause();
  }
}

function startAnimPlayback() {
  if (!animSessionId || animPreviewUrls.length === 0) return;
  if (animCurrentTime < videoTrimStart || animCurrentTime >= videoTrimEnd - 0.02) {
    showAnimFrameAtTime(videoTrimStart);
  }
  animPlaying = true;
  animLastTickMs = performance.now();
  videoPlayIcon.classList.add("hidden");
  videoPauseIcon.classList.remove("hidden");
  videoMaskOverlay.classList.add("hidden");

  const tick = (now: number) => {
    if (!animPlaying || !animSessionId || !videoMode) {
      animRafId = null;
      return;
    }
    const dtSec = Math.min(0.15, Math.max(0, (now - animLastTickMs) / 1000));
    animLastTickMs = now;
    let next = animCurrentTime + dtSec;
    const endBound = Math.max(videoTrimStart + 0.02, videoTrimEnd);
    if (next >= endBound) {
      next = videoTrimStart;
    }
    showAnimFrameAtTime(next);
    animRafId = window.requestAnimationFrame(tick);
  };
  animRafId = window.requestAnimationFrame(tick);
}

function syncVideoModelDownloadUi() {
  if (!videoMode) return;
  const installed = isVideoTrackerInstalled();
  const isDl = downloadingKey === "video-tracker";
  if (isDl) {
    videoDownloadModelBtn.classList.remove("hidden");
    const p = downloadProgress;
    videoDownloadModelBtn.textContent =
      !p || p.phase === "starting"
        ? "Downloading SAM 2.1\u2026"
        : p.phase === "verifying"
          ? "Verifying SAM 2.1\u2026"
          : `SAM 2.1: ${megabytes(p.downloaded)} / ${megabytes(p.total)} MB`;
    videoDownloadModelBtn.disabled = true;
  } else if (!installed) {
    videoDownloadModelBtn.classList.remove("hidden");
    videoDownloadModelBtn.textContent = "Download SAM 2.1 (~181 MB)";
    videoDownloadModelBtn.disabled = downloadingKey !== null;
  } else {
    videoDownloadModelBtn.classList.add("hidden");
  }
  syncVideoActionButtons();
}

function syncVideoTrimUi() {
  const dur = Math.max(0.01, videoDuration);
  const leftPct = Math.max(0, Math.min(100, (videoTrimStart / dur) * 100));
  const rightPct = Math.max(leftPct, Math.min(100, (videoTrimEnd / dur) * 100));
  videoTrimRange.style.left = `${leftPct}%`;
  videoTrimRange.style.width = `${Math.max(1, rightPct - leftPct)}%`;
  videoInVal.textContent = formatSec(videoTrimStart);
  videoOutVal.textContent = formatSec(videoTrimEnd);
  const isTrimmed = videoTrimStart > 0.05 || videoTrimEnd < videoDuration - 0.05;
  videoResetTrimBtn.classList.toggle("hidden", !isTrimmed);
  videoTimeText.textContent = `${formatSec(getActiveMediaTime())} / ${formatSec(videoDuration)}`;
}

function syncVideoActionButtons() {
  if (!videoMode) return;
  const hasKeep = videoPoints.some((p) => p.label === 1);
  const installed = isVideoTrackerInstalled();
  videoClearPointsBtn.disabled = videoPoints.length === 0 || isProcessing;
  removeBgBtn.disabled = isProcessing || !hasKeep || !installed;
  exportBtn.textContent = "Save WebP";
  exportBtn.disabled = isProcessing || !videoResultPath;
  syncRemoveBgModelTip();
  syncUndoRedoButtons();
}

function getRenderedVideoRect(): { left: number; top: number; width: number; height: number } | null {
  const frameRect = originalFrame.getBoundingClientRect();
  if (animSessionId) {
    const imgRect = originalImg.getBoundingClientRect();
    if (imgRect.width < 2 || imgRect.height < 2) return null;
    const natW = animWidth || originalImg.naturalWidth || imgRect.width;
    const natH = animHeight || originalImg.naturalHeight || imgRect.height;
    const boxW = imgRect.width;
    const boxH = imgRect.height;
    const scale = Math.min(boxW / natW, boxH / natH);
    const drawW = natW * scale;
    const drawH = natH * scale;
    const left = imgRect.left - frameRect.left + (boxW - drawW) / 2;
    const top = imgRect.top - frameRect.top + (boxH - drawH) / 2;
    return { left, top, width: drawW, height: drawH };
  }
  const vidRect = originalVideo.getBoundingClientRect();
  if (vidRect.width < 2 || vidRect.height < 2) return null;
  const natW = originalVideo.videoWidth || vidRect.width;
  const natH = originalVideo.videoHeight || vidRect.height;
  const boxW = vidRect.width;
  const boxH = vidRect.height;
  const scale = Math.min(boxW / natW, boxH / natH);
  const drawW = natW * scale;
  const drawH = natH * scale;
  const left = vidRect.left - frameRect.left + (boxW - drawW) / 2;
  const top = vidRect.top - frameRect.top + (boxH - drawH) / 2;
  return { left, top, width: drawW, height: drawH };
}

function layoutVideoOverlays() {
  if (!videoMode) return;
  const rect = getRenderedVideoRect();
  if (!rect) return;
  videoMaskOverlay.style.left = `${rect.left}px`;
  videoMaskOverlay.style.top = `${rect.top}px`;
  videoMaskOverlay.style.width = `${rect.width}px`;
  videoMaskOverlay.style.height = `${rect.height}px`;

  const dpr = window.devicePixelRatio || 1;
  videoPointsCanvas.style.left = `${rect.left}px`;
  videoPointsCanvas.style.top = `${rect.top}px`;
  videoPointsCanvas.style.width = `${rect.width}px`;
  videoPointsCanvas.style.height = `${rect.height}px`;
  const targetW = Math.max(1, Math.round(rect.width * dpr));
  const targetH = Math.max(1, Math.round(rect.height * dpr));
  if (videoPointsCanvas.width !== targetW || videoPointsCanvas.height !== targetH) {
    videoPointsCanvas.width = targetW;
    videoPointsCanvas.height = targetH;
  }
  drawVideoPoints();
}

function drawVideoPoints() {
  const ctx = videoPointsCanvas.getContext("2d");
  if (!ctx) return;
  const dpr = window.devicePixelRatio || 1;
  const w = videoPointsCanvas.width / dpr;
  const h = videoPointsCanvas.height / dpr;
  ctx.save();
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);

  for (const pt of videoPoints) {
    const px = pt.x * w;
    const py = pt.y * h;
    const isKeep = pt.label === 1;
    // Outer soft halo
    ctx.beginPath();
    ctx.arc(px, py, 9, 0, Math.PI * 2);
    ctx.fillStyle = isKeep ? "rgba(34, 197, 94, 0.28)" : "rgba(239, 68, 68, 0.28)";
    ctx.fill();
    // Solid pin
    ctx.beginPath();
    ctx.arc(px, py, 5.5, 0, Math.PI * 2);
    ctx.fillStyle = isKeep ? "#22c55e" : "#ef4444";
    ctx.fill();
    ctx.lineWidth = 1.75;
    ctx.strokeStyle = "#ffffff";
    ctx.stroke();
    // Inner + or -
    ctx.beginPath();
    ctx.strokeStyle = "#ffffff";
    ctx.lineWidth = 1.5;
    ctx.moveTo(px - 2.6, py);
    ctx.lineTo(px + 2.6, py);
    if (isKeep) {
      ctx.moveTo(px, py - 2.6);
      ctx.lineTo(px, py + 2.6);
    }
    ctx.stroke();
  }
  ctx.restore();
}

function pushVideoPointSnapshot(nextPoints: VideoPromptPoint[]) {
  const cloned = nextPoints.map((p) => ({ ...p }));
  if (videoPointHistoryIndex < videoPointHistory.length - 1) {
    videoPointHistory = videoPointHistory.slice(0, videoPointHistoryIndex + 1);
  }
  videoPointHistory.push(cloned);
  if (videoPointHistory.length > MAX_HISTORY_STEPS) {
    videoPointHistory = videoPointHistory.slice(videoPointHistory.length - MAX_HISTORY_STEPS);
  }
  videoPointHistoryIndex = videoPointHistory.length - 1;
  videoPoints = cloned.map((p) => ({ ...p }));
  drawVideoPoints();
  syncVideoActionButtons();
}

async function refreshVideoMaskPreview() {
  if (!videoMode) return;
  const seq = ++videoPreviewSeq;
  if (videoPoints.length === 0) {
    videoMaskOverlay.src = "";
    videoMaskOverlay.classList.add("hidden");
    setStatus("Click the subject to keep (right-click to exclude).");
    syncVideoActionButtons();
    return;
  }
  if (!isVideoTrackerInstalled()) {
    videoMaskOverlay.classList.add("hidden");
    setStatus("Download SAM 2.1 (~181 MB) to preview and track subjects.");
    syncVideoActionButtons();
    return;
  }

  videoPreviewBusy = true;
  syncUndoRedoButtons();
  setStatus("Previewing subject mask\u2026");
  try {
    let preview: VideoMaskPreview;
    if (animSessionId) {
      const frameKey = `${animSessionId}@${animCurrentIndex}`;
      preview = await invoke<VideoMaskPreview>("video_preview_mask", {
        frameBytes: null,
        frameKey,
        points: videoPoints,
        animSessionId,
        animFrameIndex: animCurrentIndex,
      });
    } else {
      const timeMs = Math.round((originalVideo.currentTime || 0) * 1000);
      const frameKey = `${videoPath ?? "vid"}@${timeMs}`;
      const captured = await captureVideoPreviewFrame(originalVideo, 1280);
      if (seq !== videoPreviewSeq || !videoMode) return;

      preview = await invoke<VideoMaskPreview>("video_preview_mask", {
        frameBytes: Array.from(captured.bytes),
        frameKey,
        points: videoPoints,
        animSessionId: null,
        animFrameIndex: null,
      });
    }
    if (seq !== videoPreviewSeq || !videoMode) return;

    const src = convertFileSrc(preview.maskPath);
    videoMaskOverlay.src = src.startsWith("data:") ? src : `${src}?t=${Date.now()}`;
    videoMaskOverlay.classList.remove("hidden");
    layoutVideoOverlays();
    const pct = Math.round(preview.coverage * 100);
    setStatus(`Subject selected (${pct}% of frame)${backendNote(preview.backend)}`);
  } catch (err) {
    if (seq !== videoPreviewSeq) return;
    console.error("video_preview_mask failed:", err);
    showToast(readableError(err), true);
    setStatus("Couldn't preview subject mask.", "error");
  } finally {
    if (seq === videoPreviewSeq) {
      videoPreviewBusy = false;
      syncVideoActionButtons();
    }
  }
}

async function undoVideoPoints() {
  if (!videoMode || videoPointHistoryIndex <= 0) return;
  videoPointHistoryIndex -= 1;
  videoPoints = videoPointHistory[videoPointHistoryIndex].map((p) => ({ ...p }));
  drawVideoPoints();
  syncVideoActionButtons();
  await refreshVideoMaskPreview();
}

async function redoVideoPoints() {
  if (!videoMode || videoPointHistoryIndex >= videoPointHistory.length - 1) return;
  videoPointHistoryIndex += 1;
  videoPoints = videoPointHistory[videoPointHistoryIndex].map((p) => ({ ...p }));
  drawVideoPoints();
  syncVideoActionButtons();
  await refreshVideoMaskPreview();
}

function exitVideoMode() {
  if (!videoMode) return;
  pauseActiveMedia();
  videoMode = false;
  videoCancelRequested = true;
  videoPreviewSeq++;
  videoPath = null;
  videoAssetUrl = null;
  if (videoBlobUrl) {
    URL.revokeObjectURL(videoBlobUrl);
    videoBlobUrl = null;
  }
  videoSourceBuffer = null;
  videoResultPath = null;
  videoDuration = 0;
  videoTrimStart = 0;
  videoTrimEnd = 0;
  videoPoints = [];
  videoPointHistory = [[]];
  videoPointHistoryIndex = 0;
  videoPreviewBusy = false;

  animSessionId = null;
  animWidth = 0;
  animHeight = 0;
  animFrameTimesMs = [];
  animPreviewUrls = [];
  for (const im of animPreloadedImgs) im.src = "";
  animPreloadedImgs = [];
  animCurrentTime = 0;
  animCurrentIndex = 0;
  animPlaying = false;

  originalVideo.pause();
  originalVideo.removeAttribute("src");
  originalVideo.load();
  originalVideo.classList.add("hidden");
  videoMaskOverlay.src = "";
  videoMaskOverlay.classList.add("hidden");
  videoPointsCanvas.classList.add("hidden");
  videoBar.classList.add("hidden");
  workspace.classList.remove("video-mode");
  document.body.classList.remove("video-active");
  originalFrame.classList.add("zoomable");
  resultFrame.classList.add("zoomable");
  originalModePill.classList.add("hidden");
  videoPlayIcon.classList.remove("hidden");
  videoPauseIcon.classList.add("hidden");
  void invoke("clear_video_session").catch(() => {});
}

function prepareAnimationWorkspaceShell(fileName: string, filePath: string, showVideoElement: boolean) {
  resetZoomIfReady();
  closeExportModal();
  closeReplaceConfirmModal();
  if (touchupActive) endTouchup();
  if (eraseActive) endErase();
  if (videoMode) exitVideoMode();
  currentImagePath = null;
  currentSourceRgbPath = null;
  currentResultPath = null;
  hasCutoutResult = false;
  clearPhotoCraftLayerContext();
  syncPhotoCraftEditContext();
  void invoke("clear_session_files").catch(() => {});
  void invoke("clear_video_session").catch(() => {});

  videoMode = true;
  videoPath = filePath;
  currentSourceName = filePath;
  videoResultPath = null;
  videoPoints = [];
  videoPointHistory = [[]];
  videoPointHistoryIndex = 0;

  workspace.classList.add("video-mode");
  document.body.classList.add("video-active");
  originalFrame.classList.remove("zoomable");
  resultFrame.classList.remove("zoomable");
  originalImg.src = "";
  originalImg.classList.toggle("hidden", showVideoElement);
  originalVideo.classList.toggle("hidden", !showVideoElement);
  resultImg.src = "";
  resultImg.classList.add("hidden");
  resultPlaceholder.classList.remove("hidden");
  videoMaskOverlay.src = "";
  videoMaskOverlay.classList.add("hidden");
  videoPointsCanvas.classList.remove("hidden");
  videoBar.classList.remove("hidden");

  originalModePill.textContent = "Click Subject";
  originalModePill.classList.remove("hidden");
  fileNameEl.textContent = fileName;
  fileDimsEl.textContent = "Loading clip\u2026";

  setScreenView("workspace");
  syncVideoModelDownloadUi();
  syncVideoActionButtons();
}

async function loadVideoFromPath(path: string) {
  setStatus("Loading video\u2026");
  try {
    const info = await invoke<LoadedVideoInfo>("load_video_file", { path });
    prepareAnimationWorkspaceShell(info.fileName, info.path, true);

    videoAssetUrl = convertFileSrc(info.path);
    // Load the clip bytes into a same-origin blob: URL so drawing <video> onto
    // an offscreen canvas never taints it in Windows WebView2 (tauri.localhost vs asset.localhost),
    // and reuse the buffer directly in mp4box without fetching the file twice.
    let playbackUrl = videoAssetUrl;
    try {
      const resp = await fetch(videoAssetUrl);
      if (resp.ok) {
        const buf = await resp.arrayBuffer();
        videoSourceBuffer = buf;
        const blob = new Blob([buf], { type: mimeForVideoPath(info.path) });
        videoBlobUrl = URL.createObjectURL(blob);
        playbackUrl = videoBlobUrl;
      }
    } catch (fetchErr) {
      console.warn("Couldn't create same-origin blob URL for video; falling back to asset URL:", fetchErr);
    }

    await new Promise<void>((resolve, reject) => {
      const onLoaded = () => {
        cleanup();
        resolve();
      };
      const onErr = () => {
        cleanup();
        reject(new Error("WebView couldn't decode this video file. Try an H.264 MP4 clip."));
      };
      const cleanup = () => {
        originalVideo.removeEventListener("loadeddata", onLoaded);
        originalVideo.removeEventListener("error", onErr);
      };
      originalVideo.crossOrigin = "anonymous";
      originalVideo.addEventListener("loadeddata", onLoaded, { once: true });
      originalVideo.addEventListener("error", onErr, { once: true });
      originalVideo.src = playbackUrl;
      originalVideo.load();
    });

    videoDuration = Number.isFinite(originalVideo.duration) && originalVideo.duration > 0 ? originalVideo.duration : 1;
    videoTrimStart = 0;
    videoTrimEnd = videoDuration;
    videoScrubSlider.min = "0";
    videoScrubSlider.max = String(videoDuration);
    videoScrubSlider.step = String(Math.max(0.01, Math.min(0.04, videoDuration / 200)));
    videoScrubSlider.value = "0";
    originalVideo.currentTime = 0;

    const vw = originalVideo.videoWidth || 0;
    const vh = originalVideo.videoHeight || 0;
    fileDimsEl.textContent = `${vw} \u00d7 ${vh}px \u00b7 ${formatSec(videoDuration)}`;
    syncVideoTrimUi();
    layoutVideoOverlays();
    syncAllSliderFills();
    setStatus(
      isVideoTrackerInstalled()
        ? "Click the subject to keep (right-click to exclude)."
        : "Download SAM 2.1 (~181 MB) to track subjects in video.",
    );
  } catch (err) {
    exitVideoMode();
    resetWorkspace();
    console.error("load_video_file failed:", err);
    showToast(readableError(err), true);
  }
}

async function loadAnimatedImageFromPath(path: string) {
  setStatus("Loading animation\u2026");
  try {
    const info = await invoke<LoadedAnimationInfo>("load_animated_image", { path });
    prepareAnimationWorkspaceShell(info.fileName, info.path, false);

    animSessionId = info.sessionId;
    animWidth = info.width;
    animHeight = info.height;
    animFrameTimesMs = info.frameTimesMs;
    animPreviewUrls = info.previewPaths.map((p) => convertFileSrc(p));
    animCurrentTime = 0;
    animCurrentIndex = 0;
    animPlaying = false;

    videoDuration = Math.max(0.05, info.durationSec);
    videoTrimStart = 0;
    videoTrimEnd = videoDuration;
    videoScrubSlider.min = "0";
    videoScrubSlider.max = String(videoDuration);
    videoScrubSlider.step = String(Math.max(0.01, Math.min(0.04, videoDuration / Math.max(10, info.frameCount))));
    videoScrubSlider.value = "0";

    // Display frame 0 and wait for layout so overlay bounds align pixel-accurately.
    if (animPreviewUrls.length > 0) {
      await new Promise<void>((resolve) => {
        const done = () => resolve();
        originalImg.addEventListener("load", done, { once: true });
        originalImg.addEventListener("error", done, { once: true });
        originalImg.src = animPreviewUrls[0];
      });
      // Preload remaining preview frames quietly so scrubbing and playback never flicker.
      animPreloadedImgs = animPreviewUrls.slice(1).map((u) => {
        const im = new Image();
        im.src = u;
        return im;
      });
    }

    const fmt = info.format.toUpperCase();
    fileDimsEl.textContent = `${info.width} \u00d7 ${info.height}px \u00b7 ${info.frameCount} frames (${fmt})`;
    syncVideoTrimUi();
    layoutVideoOverlays();
    syncAllSliderFills();
    setStatus(
      isVideoTrackerInstalled()
        ? "Click the subject to keep (right-click to exclude)."
        : "Download SAM 2.1 (~181 MB) to track subjects in animations.",
    );
  } catch (err) {
    exitVideoMode();
    resetWorkspace();
    console.error("load_animated_image failed:", err);
    showToast(readableError(err), true);
  }
}

function cancelVideoProcessing() {
  videoCancelRequested = true;
  void invoke("video_track_cancel").catch(() => {});
}

async function runVideoRemoval() {
  if (!videoMode || !videoPath || isProcessing) return;
  if (!animSessionId && !videoAssetUrl) return;
  if (!isVideoTrackerInstalled()) {
    showToast("Download SAM 2.1 (~181 MB) first.", true);
    return;
  }
  if (!videoPoints.some((p) => p.label === 1)) {
    showToast("Left-click the subject you want to isolate first.", true);
    return;
  }

  pauseActiveMedia();
  videoCancelRequested = false;
  isProcessing = true;
  removeBgBtn.disabled = true;
  removeBgBtn.classList.add("hidden");
  cancelBtn.classList.remove("hidden");
  exportBtn.disabled = true;
  videoClearPointsBtn.disabled = true;
  syncUndoRedoButtons();

  resultPlaceholder.classList.add("hidden");
  resultImg.classList.add("hidden");
  processingOverlay.classList.remove("hidden");
  processingLabel.textContent = animSessionId ? "Preparing animation frames\u2026" : "Decoding video frames\u2026";
  setStatus(animSessionId ? "Tracking animation\u2026" : "Decoding clip\u2026");

  try {
    const targetFps = Number(videoFpsSelect.value) || 0;
    const maxSize = Number(videoMaxSizeSelect.value) || 0;
    const quality = Number(videoQualitySlider.value) || 85;
    const loopForever = videoLoopCheck.checked;
    const autoCrop = videoAutoCropCheck.checked;
    const seedTime = Math.max(videoTrimStart, Math.min(videoTrimEnd, getActiveMediaTime() || videoTrimStart));

    let res: VideoTrackResult;
    if (animSessionId) {
      res = await invoke<VideoTrackResult>("video_track_animation", {
        args: {
          sessionId: animSessionId,
          trimStart: videoTrimStart,
          trimEnd: videoTrimEnd,
          seedTime,
          targetFps,
          maxSize,
          quality,
          lossless: quality >= 100,
          loopForever,
          autoCrop,
          points: videoPoints,
        },
      });
    } else {
      // Buffer frames cleanly in two passes: collect encoded JPEGs in order, then push to Rust session.
      const framesBuffer: Uint8Array[] = [];
      const extracted = await extractTrimmedVideoFrames({
        videoEl: originalVideo,
        sourceUrl: videoAssetUrl!,
        sourceBuffer: videoSourceBuffer,
        trimStart: videoTrimStart,
        trimEnd: videoTrimEnd,
        targetFps,
        maxSize,
        seedTime,
        isCancelled: () => videoCancelRequested,
        onFrame: async (idx, total, bytes) => {
          framesBuffer[idx] = bytes;
          processingLabel.textContent = `Decoding frame ${idx + 1} / ${total}\u2026`;
        },
      });

      if (videoCancelRequested) throw new Error("Cancelled.");

      const sessionId = await invoke<string>("video_track_begin", {
        args: {
          totalFrames: extracted.totalFrames,
          seedIndex: extracted.seedIndex,
          width: extracted.width,
          height: extracted.height,
          fps: extracted.fps,
          quality,
          lossless: quality >= 100,
          loopForever,
          autoCrop,
          points: videoPoints,
        },
      });

      for (let i = 0; i < extracted.totalFrames; i++) {
        if (videoCancelRequested) {
          void invoke("video_track_cancel").catch(() => {});
          throw new Error("Cancelled.");
        }
        processingLabel.textContent = `Uploading frame ${i + 1} / ${extracted.totalFrames}\u2026`;
        await invoke("video_track_push_frame", {
          sessionId,
          index: i,
          frameBytes: Array.from(framesBuffer[i]),
        });
      }
      framesBuffer.length = 0;

      processingLabel.textContent = `Tracking subject (0 / ${extracted.totalFrames})\u2026`;
      setStatus("Tracking subject\u2026");

      res = await invoke<VideoTrackResult>("video_track_run", { sessionId });
    }

    videoResultPath = res.resultPath;
    const src = convertFileSrc(res.resultPath);
    resultImg.src = src.startsWith("data:") ? src : `${src}?t=${Date.now()}`;
    resultImg.classList.remove("hidden");
    resultPlaceholder.classList.add("hidden");

    const kb = Math.max(1, Math.round(res.fileSize / 1024));
    const sizeStr = kb >= 1024 ? `${(kb / 1024).toFixed(1)} MB` : `${kb} KB`;
    setStatus(
      `Done in ${(res.elapsedMs / 1000).toFixed(1)}s \u00b7 ${res.frameCount} frames \u00b7 ${sizeStr}${backendNote(res.backend)}`,
      "success",
    );
  } catch (err) {
    const message = readableError(err);
    if (message === "Cancelled.") {
      setStatus("Cancelled.");
    } else {
      console.error("video removal failed:", err);
      showToast(message, true);
      setStatus("Background removal failed.", "error");
    }
    if (videoResultPath) {
      resultImg.classList.remove("hidden");
    } else {
      resultPlaceholder.classList.remove("hidden");
    }
  } finally {
    isProcessing = false;
    removeBgBtn.classList.remove("hidden");
    cancelBtn.classList.add("hidden");
    processingOverlay.classList.add("hidden");
    syncVideoActionButtons();
  }
}

async function saveVideoWebp() {
  if (!videoMode || !videoResultPath || isProcessing) return;
  isProcessing = true;
  removeBgBtn.disabled = true;
  exportBtn.disabled = true;
  try {
    const baseName = sourceStem();
    const fileStem = expandFileTemplate(exportOptions.fileName, baseName);
    const destination = await save({
      defaultPath: lastExportDir ? `${lastExportDir}/${fileStem}.webp` : `${fileStem}.webp`,
      filters: [{ name: "Animated WebP", extensions: ["webp"] }],
    });
    if (!destination) return;
    const dir = destination.slice(0, Math.max(destination.lastIndexOf("\\"), destination.lastIndexOf("/")));
    if (dir) lastExportDir = dir;

    await invoke<string>("export_video_webp", {
      resultPath: videoResultPath,
      outputPath: destination,
    });
    setStatus(`Saved animated WebP to ${destination}`, "success");
    showToast("Saved animated WebP.");
  } catch (err) {
    console.error("export_video_webp failed:", err);
    showToast(readableError(err), true);
  } finally {
    isProcessing = false;
    syncVideoActionButtons();
  }
}

videoPointsCanvas.addEventListener("contextmenu", (e) => {
  e.preventDefault();
});

videoPointsCanvas.addEventListener("pointerdown", (e) => {
  if (!videoMode || isProcessing) return;
  if (e.button !== 0 && e.button !== 2) return;
  e.preventDefault();
  pauseActiveMedia();
  const rect = videoPointsCanvas.getBoundingClientRect();
  if (rect.width < 2 || rect.height < 2) return;
  const x = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
  const y = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
  const label: 1 | 0 = e.button === 2 ? 0 : 1;
  pushVideoPointSnapshot([...videoPoints, { x, y, label }]);
  void refreshVideoMaskPreview();
});

videoClearPointsBtn.addEventListener("click", () => {
  if (!videoMode || isProcessing || videoPoints.length === 0) return;
  pushVideoPointSnapshot([]);
  void refreshVideoMaskPreview();
});

videoDownloadModelBtn.addEventListener("click", () => {
  if (!downloadingKey) void startModelDownload("video-tracker");
});

videoPlayBtn.addEventListener("click", () => {
  if (!videoMode) return;
  if (animSessionId) {
    if (animPlaying) pauseActiveMedia();
    else startAnimPlayback();
    return;
  }
  if (originalVideo.paused) {
    if (originalVideo.currentTime < videoTrimStart || originalVideo.currentTime >= videoTrimEnd - 0.04) {
      originalVideo.currentTime = videoTrimStart;
    }
    void originalVideo.play();
  } else {
    originalVideo.pause();
  }
});

originalVideo.addEventListener("play", () => {
  videoPlayIcon.classList.add("hidden");
  videoPauseIcon.classList.remove("hidden");
  videoMaskOverlay.classList.add("hidden");
});

originalVideo.addEventListener("pause", () => {
  videoPlayIcon.classList.remove("hidden");
  videoPauseIcon.classList.add("hidden");
});

originalVideo.addEventListener("timeupdate", () => {
  if (!videoMode || animSessionId) return;
  if (!originalVideo.paused && originalVideo.currentTime >= videoTrimEnd) {
    originalVideo.currentTime = videoTrimStart;
  }
  videoScrubSlider.value = String(originalVideo.currentTime);
  syncVideoTrimUi();
});

videoScrubSlider.addEventListener("input", () => {
  if (!videoMode) return;
  pauseActiveMedia();
  const t = Number(videoScrubSlider.value) || 0;
  videoMaskOverlay.classList.add("hidden");
  if (animSessionId) {
    showAnimFrameAtTime(t);
  } else {
    originalVideo.currentTime = t;
    syncVideoTrimUi();
  }
});

videoSetInBtn.addEventListener("click", () => {
  if (!videoMode) return;
  const t = getActiveMediaTime();
  videoTrimStart = Math.max(0, Math.min(t, Math.max(0, videoTrimEnd - 0.1)));
  syncVideoTrimUi();
});

videoSetOutBtn.addEventListener("click", () => {
  if (!videoMode) return;
  const t = getActiveMediaTime() || videoDuration;
  videoTrimEnd = Math.min(videoDuration, Math.max(t, Math.min(videoDuration, videoTrimStart + 0.1)));
  syncVideoTrimUi();
});

videoResetTrimBtn.addEventListener("click", () => {
  if (!videoMode) return;
  videoTrimStart = 0;
  videoTrimEnd = videoDuration;
  syncVideoTrimUi();
});

videoQualitySlider.addEventListener("input", () => {
  videoQualityVal.textContent = `${videoQualitySlider.value}%`;
  syncAllSliderFills();
});

window.addEventListener("resize", () => {
  if (videoMode) layoutVideoOverlays();
});

window.addEventListener("keydown", (e) => {
  if (!videoMode || isBlockingModalOpen() || isProcessing) return;
  const tag = (e.target as HTMLElement | null)?.tagName;
  if (tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA") return;
  if (e.code === "Space") {
    e.preventDefault();
    videoPlayBtn.click();
  }
});

void listen<VideoProgressEvent>("video-progress", (event) => {
  if (!videoMode || !isProcessing) return;
  const p = event.payload;
  if (p.phase === "tracking") {
    const via = p.backend && p.backend !== "..." ? ` (${p.backend})` : "";
    processingLabel.textContent = `Tracking subject ${p.current} / ${p.total}${via}\u2026`;
  } else if (p.phase === "encoding") {
    processingLabel.textContent = `Encoding animated WebP (${p.current} / ${p.total})\u2026`;
  }
});

// ---------- Init ----------
// Kept at the bottom of the module so every const/let state variable and DOM
// reference (including PhotoCraft integration) is initialized before
// resetWorkspace() runs.

applyTheme(loadStoredTheme());
resetWorkspace();
updateExportUi();
syncAllSliderFills();
initCustomThemes();

// Show the app version in Settings › About. If it can't be read, the pill stays hidden.
getVersion()
  .then((version) => {
    appVersion.textContent = `v${version}`;
    appVersion.classList.remove("hidden");
  })
  .catch((err) => console.warn("couldn't read app version:", err));

void refreshCustomModels();
renderPresetSelect();

// Initialize hardware info, models, and PhotoCraft status, then open Welcome once on first launch.
void Promise.allSettled([
  invoke("set_memory_options", { lowmem: lowMemMode, resolution: resMode })
    .catch((err) => console.warn("set_memory_options failed:", err))
    .then(() => refreshMemoryStatus())
    .then(() => initModelPicker()),
  invoke("set_gpu_mode", { mode: gpuMode })
    .then(() => refreshGpuStatus())
    .catch((err) => console.warn("set_gpu_mode failed:", err)),
  refreshModelDownloads(false),
  invoke<PhotoCraftConfig>("photocraft_get_config")
    .then((cfg) => renderPhotoCraftConfig(cfg))
    .catch((err) => console.warn("photocraft_get_config failed:", err)),
  invoke<PhotoCraftStatus>("photocraft_status")
    .then((status) => renderPhotoCraftStatus(status))
    .catch((err) => console.warn("photocraft_status failed:", err)),
]).then(() => {
  if (!pcConfig.onboardingCompleted) {
    openWelcomeModal(false);
  }
});


