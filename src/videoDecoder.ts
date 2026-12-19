// WebView-native MP4 decoding using WebCodecs + mp4box (BSD-3-Clause), with
// automatic fallback to <video> seek capture when WebCodecs or codec config
// isn't available. Zero FFmpeg binary required.

import { createFile, DataStream, Endianness } from "mp4box";

export interface DecodedClipMeta {
  width: number;
  height: number;
  duration: number;
  sourceFps: number;
}

export interface ExtractFramesOptions {
  videoEl: HTMLVideoElement;
  sourceUrl: string;
  sourceBuffer?: ArrayBuffer | null;
  trimStart: number;
  trimEnd: number;
  targetFps: number;
  maxSize: number; // 0 = source resolution
  seedTime: number;
  isCancelled: () => boolean;
  onFrame: (index: number, total: number, bytes: Uint8Array) => Promise<void>;
}

export interface ExtractFramesResult {
  totalFrames: number;
  seedIndex: number;
  width: number;
  height: number;
  fps: number;
  decoderUsed: "webcodecs" | "video-seek";
}

export function computeTargetDimensions(
  srcW: number,
  srcH: number,
  maxSize: number,
): { width: number; height: number } {
  let w = Math.max(2, Math.round(srcW));
  let h = Math.max(2, Math.round(srcH));
  if (maxSize > 0 && Math.max(w, h) > maxSize) {
    const scale = maxSize / Math.max(w, h);
    w = Math.max(2, Math.round(w * scale));
    h = Math.max(2, Math.round(h * scale));
  }
  // Keep even dimensions for cleaner WebP encoding.
  w = w % 2 === 0 ? w : w - 1;
  h = h % 2 === 0 ? h : h - 1;
  return { width: Math.max(2, w), height: Math.max(2, h) };
}

export async function canvasToJpegBytes(
  canvas: HTMLCanvasElement,
  quality = 0.94,
): Promise<Uint8Array> {
  const blob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(
      (b) => (b ? resolve(b) : reject(new Error("Canvas frame capture failed."))),
      "image/jpeg",
      quality,
    );
  });
  return new Uint8Array(await blob.arrayBuffer());
}

/** Captures the currently displayed <video> frame at up to 1280px for instant SAM 2.1 preview. */
export async function captureVideoPreviewFrame(
  videoEl: HTMLVideoElement,
  maxSide = 1280,
): Promise<{ bytes: Uint8Array; width: number; height: number }> {
  const srcW = videoEl.videoWidth || 640;
  const srcH = videoEl.videoHeight || 360;
  const { width, height } = computeTargetDimensions(srcW, srcH, maxSide);
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Couldn't initialize 2D canvas.");
  ctx.drawImage(videoEl, 0, 0, width, height);
  const bytes = await canvasToJpegBytes(canvas, 0.95);
  return { bytes, width, height };
}

interface Mp4SampleInfo {
  cts: number; // presentation time in seconds
  dts: number; // decode time in seconds
  duration: number;
  isSync: boolean;
  data: Uint8Array;
}

interface ParsedMp4Video {
  codec: string;
  codedWidth: number;
  codedHeight: number;
  description?: Uint8Array;
  fps: number;
  samples: Mp4SampleInfo[];
}

function extractCodecDescription(mp4File: ReturnType<typeof createFile>, trackId: number): Uint8Array | undefined {
  const trak = mp4File.getTrackById(trackId);
  const entry = trak?.mdia?.minf?.stbl?.stsd?.entries?.[0] as unknown as Record<string, unknown> | undefined;
  if (!entry) return undefined;
  const box = (entry.avcC ?? entry.hvcC ?? entry.vpcC ?? entry.av1C) as
    | { write?: (stream: DataStream) => void }
    | undefined;
  if (!box || typeof box.write !== "function") return undefined;
  const stream = new DataStream(undefined, 0, Endianness.BIG_ENDIAN);
  box.write(stream);
  // Strip the 8-byte MP4 box header (size + 4cc) to obtain raw decoder configuration record.
  return new Uint8Array(stream.buffer, 8);
}

async function parseMp4ForWebCodecs(
  sourceUrl: string,
  sourceBuffer?: ArrayBuffer | null,
): Promise<ParsedMp4Video | null> {
  if (typeof VideoDecoder === "undefined" || typeof EncodedVideoChunk === "undefined") {
    return null;
  }
  let buf: ArrayBuffer;
  if (sourceBuffer && sourceBuffer.byteLength >= 64) {
    buf = sourceBuffer.slice(0);
  } else {
    const resp = await fetch(sourceUrl);
    if (!resp.ok) return null;
    buf = await resp.arrayBuffer();
  }
  if (buf.byteLength < 64) return null;
  // Only feed ISO BMFF containers (MP4/MOV: "ftyp" at offset 4) into mp4box.
  const hdr = new Uint8Array(buf, 0, 12);
  if (hdr[4] !== 0x66 || hdr[5] !== 0x74 || hdr[6] !== 0x79 || hdr[7] !== 0x70) {
    return null;
  }

  return new Promise<ParsedMp4Video | null>((resolve) => {
    const mp4 = createFile();
    let videoTrack: {
      id: number;
      codec: string;
      timescale: number;
      nb_samples: number;
      duration: number;
      video: { width: number; height: number };
    } | null = null;
    const samples: Mp4SampleInfo[] = [];
    let settled = false;

    const finish = (val: ParsedMp4Video | null) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };

    mp4.onError = () => finish(null);

    mp4.onReady = (info) => {
      const vt = info.videoTracks?.[0];
      if (!vt || !vt.video) {
        finish(null);
        return;
      }
      videoTrack = {
        id: vt.id,
        codec: vt.codec,
        timescale: vt.timescale,
        nb_samples: vt.nb_samples,
        duration: vt.duration,
        video: { width: vt.video.width, height: vt.video.height },
      };
      mp4.setExtractionOptions(vt.id, null, { nbSamples: Math.max(1000, vt.nb_samples || 1000) });
      mp4.start();
    };

    mp4.onSamples = (_id, _user, chunkSamples) => {
      if (!videoTrack) return;
      const ts = videoTrack.timescale || 1000;
      for (const s of chunkSamples) {
        if (!s.data) continue;
        samples.push({
          cts: s.cts / ts,
          dts: s.dts / ts,
          duration: s.duration / ts,
          isSync: !!s.is_sync,
          data: new Uint8Array(s.data),
        });
      }
    };

    try {
      const mp4Buf = buf as ArrayBuffer & { fileStart: number };
      mp4Buf.fileStart = 0;
      mp4.appendBuffer(mp4Buf);
      mp4.flush();
    } catch {
      finish(null);
      return;
    }

    if (!videoTrack || samples.length === 0) {
      finish(null);
      return;
    }

    const vt = videoTrack as {
      id: number;
      codec: string;
      timescale: number;
      nb_samples: number;
      duration: number;
      video: { width: number; height: number };
    };
    const durSec = vt.duration && vt.timescale ? vt.duration / vt.timescale : 0;
    const fps = durSec > 0 ? Math.max(1, Math.min(120, samples.length / durSec)) : 30;
    const description = extractCodecDescription(mp4, vt.id);
    finish({
      codec: vt.codec,
      codedWidth: vt.video.width,
      codedHeight: vt.video.height,
      description,
      fps,
      samples,
    });
  });
}

function buildTargetTimestamps(trimStart: number, trimEnd: number, targetFps: number): number[] {
  const safeEnd = Math.max(trimStart + 0.04, trimEnd);
  const step = 1 / Math.max(1, targetFps);
  const times: number[] = [];
  for (let t = trimStart; t <= safeEnd + 0.0005; t += step) {
    times.push(Math.min(t, safeEnd));
    if (times.length >= 600) break; // safety cap (~25s at 24fps)
  }
  if (times.length === 0) times.push(trimStart);
  return times;
}

function findNearestIndex(times: number[], target: number): number {
  let bestIdx = 0;
  let bestDist = Infinity;
  for (let i = 0; i < times.length; i++) {
    const d = Math.abs(times[i] - target);
    if (d < bestDist) {
      bestDist = d;
      bestIdx = i;
    }
  }
  return bestIdx;
}

async function extractWithWebCodecs(
  parsed: ParsedMp4Video,
  opts: ExtractFramesOptions,
): Promise<ExtractFramesResult | null> {
  const config: VideoDecoderConfig = {
    codec: parsed.codec,
    codedWidth: parsed.codedWidth,
    codedHeight: parsed.codedHeight,
    ...(parsed.description ? { description: parsed.description } : {}),
  };
  let support: VideoDecoderSupport;
  try {
    support = await VideoDecoder.isConfigSupported(config);
  } catch {
    return null;
  }
  if (!support.supported) return null;

  const effectiveFps = opts.targetFps > 0 ? Math.min(opts.targetFps, parsed.fps) : parsed.fps;
  const targetTimes = buildTargetTimestamps(opts.trimStart, opts.trimEnd, effectiveFps);
  const totalFrames = targetTimes.length;
  const seedIndex = findNearestIndex(targetTimes, opts.seedTime);
  const { width, height } = computeTargetDimensions(parsed.codedWidth, parsed.codedHeight, opts.maxSize);

  // Find decode range: start from the last keyframe at or before trimStart, end slightly after trimEnd.
  let startSampleIdx = 0;
  for (let i = 0; i < parsed.samples.length; i++) {
    if (parsed.samples[i].isSync && parsed.samples[i].cts <= opts.trimStart + 0.002) {
      startSampleIdx = i;
    }
    if (parsed.samples[i].cts > opts.trimStart + 0.002) break;
  }
  let endSampleIdx = parsed.samples.length - 1;
  for (let i = startSampleIdx; i < parsed.samples.length; i++) {
    if (parsed.samples[i].cts > opts.trimEnd + 0.12) {
      endSampleIdx = i;
      break;
    }
  }

  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;

  let nextTargetIdx = 0;
  let lastFrameBytes: Uint8Array | null = null;
  let decodeError: Error | null = null;
  const pendingWrites: Promise<void>[] = [];

  const decoder = new VideoDecoder({
    output: (frame: VideoFrame) => {
      try {
        if (opts.isCancelled() || nextTargetIdx >= totalFrames) return;
        const ptsSec = (frame.timestamp || 0) / 1_000_000;
        const halfStep = 0.5 / Math.max(1, effectiveFps);
        if (ptsSec + halfStep < targetTimes[nextTargetIdx]) return;

        ctx.drawImage(frame, 0, 0, width, height);
        // Capture synchronous pixel snapshot before closing the GPU VideoFrame.
        const snap = document.createElement("canvas");
        snap.width = width;
        snap.height = height;
        const sctx = snap.getContext("2d");
        sctx?.drawImage(canvas, 0, 0);

        const matchedIndices: number[] = [];
        while (nextTargetIdx < totalFrames && ptsSec + halfStep >= targetTimes[nextTargetIdx]) {
          matchedIndices.push(nextTargetIdx);
          nextTargetIdx++;
        }

        const work = (async () => {
          const bytes = await canvasToJpegBytes(snap, 0.94);
          lastFrameBytes = bytes;
          for (const idx of matchedIndices) {
            if (opts.isCancelled()) return;
            await opts.onFrame(idx, totalFrames, bytes);
          }
        })();
        pendingWrites.push(work);
      } finally {
        frame.close();
      }
    },
    error: (err) => {
      decodeError = err instanceof Error ? err : new Error(String(err));
    },
  });

  try {
    decoder.configure(config);
    for (let i = startSampleIdx; i <= endSampleIdx; i++) {
      if (opts.isCancelled()) break;
      if (decodeError) throw decodeError;
      const s = parsed.samples[i];
      decoder.decode(
        new EncodedVideoChunk({
          type: s.isSync ? "key" : "delta",
          timestamp: Math.round(s.cts * 1_000_000),
          duration: Math.max(1, Math.round(s.duration * 1_000_000)),
          data: s.data,
        }),
      );
      // Throttle decoder queue so we never pile up dozens of GPU frames in memory.
      while (decoder.decodeQueueSize > 8 && !opts.isCancelled() && !decodeError) {
        await new Promise((r) => setTimeout(r, 8));
      }
    }
    if (!opts.isCancelled() && !decodeError) {
      await decoder.flush();
    }
  } catch {
    try {
      decoder.close();
    } catch {
      // ignore close errors
    }
    return null;
  }

  try {
    decoder.close();
  } catch {
    // ignore
  }
  await Promise.all(pendingWrites);
  if (opts.isCancelled()) {
    throw new Error("Cancelled.");
  }
  if (decodeError) return null;

  // Pad any trailing target timestamp with the last decoded frame if clip ended slightly early.
  if (lastFrameBytes && nextTargetIdx > 0 && nextTargetIdx < totalFrames) {
    for (let idx = nextTargetIdx; idx < totalFrames; idx++) {
      await opts.onFrame(idx, totalFrames, lastFrameBytes);
    }
    nextTargetIdx = totalFrames;
  }

  if (nextTargetIdx === 0) return null;
  return {
    totalFrames: nextTargetIdx,
    seedIndex: Math.min(seedIndex, nextTargetIdx - 1),
    width,
    height,
    fps: effectiveFps,
    decoderUsed: "webcodecs",
  };
}

function seekVideoTo(videoEl: HTMLVideoElement, seconds: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const target = Math.max(0, Math.min(seconds, Math.max(0, (videoEl.duration || 0) - 0.005)));
    if (Math.abs(videoEl.currentTime - target) < 0.004 && videoEl.readyState >= 2) {
      resolve();
      return;
    }
    const timer = window.setTimeout(() => {
      cleanup();
      resolve();
    }, 2500);
    const onSeeked = () => {
      cleanup();
      resolve();
    };
    const onError = () => {
      cleanup();
      reject(new Error("Couldn't seek video frame."));
    };
    const cleanup = () => {
      window.clearTimeout(timer);
      videoEl.removeEventListener("seeked", onSeeked);
      videoEl.removeEventListener("error", onError);
    };
    videoEl.addEventListener("seeked", onSeeked, { once: true });
    videoEl.addEventListener("error", onError, { once: true });
    videoEl.currentTime = target;
  });
}

async function extractWithVideoSeek(opts: ExtractFramesOptions): Promise<ExtractFramesResult> {
  const effectiveFps = opts.targetFps > 0 ? opts.targetFps : 24;
  const targetTimes = buildTargetTimestamps(opts.trimStart, opts.trimEnd, effectiveFps);
  const totalFrames = targetTimes.length;
  const seedIndex = findNearestIndex(targetTimes, opts.seedTime);
  const srcW = opts.videoEl.videoWidth || 640;
  const srcH = opts.videoEl.videoHeight || 360;
  const { width, height } = computeTargetDimensions(srcW, srcH, opts.maxSize);

  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Couldn't initialize 2D canvas.");

  const prevTime = opts.videoEl.currentTime;
  opts.videoEl.pause();
  try {
    for (let i = 0; i < totalFrames; i++) {
      if (opts.isCancelled()) throw new Error("Cancelled.");
      await seekVideoTo(opts.videoEl, targetTimes[i]);
      ctx.drawImage(opts.videoEl, 0, 0, width, height);
      const bytes = await canvasToJpegBytes(canvas, 0.94);
      await opts.onFrame(i, totalFrames, bytes);
    }
  } finally {
    try {
      await seekVideoTo(opts.videoEl, prevTime);
    } catch {
      // ignore restore failure
    }
  }

  return {
    totalFrames,
    seedIndex,
    width,
    height,
    fps: effectiveFps,
    decoderUsed: "video-seek",
  };
}

export async function extractTrimmedVideoFrames(
  opts: ExtractFramesOptions,
): Promise<ExtractFramesResult> {
  try {
    const parsed = await parseMp4ForWebCodecs(opts.sourceUrl, opts.sourceBuffer);
    if (parsed) {
      const wcRes = await extractWithWebCodecs(parsed, opts);
      if (wcRes) return wcRes;
    }
  } catch (err) {
    if (err instanceof Error && err.message === "Cancelled.") throw err;
    console.warn("WebCodecs decode fell back to <video> seek:", err);
  }
  return extractWithVideoSeek(opts);
}
