'use client';

export interface ExtractedVideoFrame {
  timestampSec: number;
  label: string;
  burstIndex: number;
  frameInBurst: number;
  mimeType: 'image/jpeg';
  base64: string;
}

export interface VideoFrameExtractionResult {
  durationSec: number;
  width: number;
  height: number;
  burstCount: number;
  burstTimestamps: number[];
  frames: ExtractedVideoFrame[];
}

const BURST_FRAMES_COUNT = 6;
const BURST_STEP_SEC = 0.1;
const MAX_FRAME_DIM = 640;
const JPEG_QUALITY = 0.78;
const METADATA_TIMEOUT_MS = 20_000;
const SEEK_TIMEOUT_MS = 8_000;

function formatTimestamp(sec: number): string {
  return `${Math.max(0, sec).toFixed(2)}s`;
}

function waitForMetadata(video: HTMLVideoElement): Promise<void> {
  return new Promise((resolve, reject) => {
    if (video.readyState >= 1 && Number.isFinite(video.duration) && video.duration > 0) {
      resolve();
      return;
    }

    const timeout = window.setTimeout(() => {
      cleanup();
      reject(new Error('Timed out loading video metadata in browser.'));
    }, METADATA_TIMEOUT_MS);

    const onLoaded = () => {
      cleanup();
      if (!Number.isFinite(video.duration) || video.duration <= 0) {
        reject(new Error('Video reported invalid or zero duration.'));
        return;
      }
      resolve();
    };

    const onError = () => {
      cleanup();
      const mediaErr = video.error;
      reject(
        new Error(
          mediaErr?.message
            ? `Browser could not decode video: ${mediaErr.message}`
            : 'Browser could not decode video metadata (unsupported codec or corrupt file).'
        )
      );
    };

    const cleanup = () => {
      window.clearTimeout(timeout);
      video.removeEventListener('loadedmetadata', onLoaded);
      video.removeEventListener('error', onError);
    };

    video.addEventListener('loadedmetadata', onLoaded);
    video.addEventListener('error', onError);
  });
}

function seekVideoTo(video: HTMLVideoElement, targetSec: number): Promise<void> {
  const safeMax = Math.max(0, video.duration - 0.02);
  const clamped = Math.min(safeMax, Math.max(0, targetSec));

  if (Math.abs(video.currentTime - clamped) < 0.015 && video.readyState >= 2) {
    return Promise.resolve();
  }

  return new Promise((resolve, reject) => {
    const timeout = window.setTimeout(() => {
      cleanup();
      reject(new Error(`Timed out seeking video to ${clamped.toFixed(2)}s.`));
    }, SEEK_TIMEOUT_MS);

    const onSeeked = () => {
      cleanup();
      resolve();
    };

    const onError = () => {
      cleanup();
      reject(new Error(`Failed seeking video to ${clamped.toFixed(2)}s.`));
    };

    const cleanup = () => {
      window.clearTimeout(timeout);
      video.removeEventListener('seeked', onSeeked);
      video.removeEventListener('error', onError);
    };

    video.addEventListener('seeked', onSeeked);
    video.addEventListener('error', onError);

    try {
      video.currentTime = clamped;
    } catch (err) {
      cleanup();
      reject(err instanceof Error ? err : new Error(String(err)));
    }
  });
}

function computeFrameDiff(a: Uint8ClampedArray, b: Uint8ClampedArray): number {
  const len = Math.min(a.length, b.length);
  if (len === 0) return 0;
  let sum = 0;
  let samples = 0;
  // Step by 4 pixels (16 bytes) for speed on mobile devices
  for (let i = 0; i < len; i += 16) {
    sum += Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]);
    samples += 3;
  }
  return samples > 0 ? sum / samples : 0;
}

function selectBurstTimestamps(
  durationSec: number,
  changes: Array<{ t: number; diff: number }>
): number[] {
  const burstSpan = (BURST_FRAMES_COUNT - 1) * BURST_STEP_SEC; // 0.5s
  const maxStart = Math.max(0, durationSec - burstSpan - 0.03);

  if (durationSec <= 0.8 || maxStart <= 0.05) {
    return [0];
  }

  // Decide how many burst points to capture based on clip length (2 to 5 bursts = 12 to 30 frames)
  const targetBursts =
    durationSec < 2.5 ? 2 : durationSec < 6 ? 3 : durationSec < 18 ? 4 : 5;
  const minSeparation = Math.max(0.65, Math.min(2.5, durationSec / (targetBursts + 1.5)));

  const chosen: number[] = [];

  // Always prefer big visual changes first
  const sortedByChange = [...changes]
    .filter((c) => c.t >= 0 && c.t <= maxStart)
    .sort((a, b) => b.diff - a.diff);

  for (const candidate of sortedByChange) {
    if (chosen.length >= Math.max(1, targetBursts - 1)) break;
    const clamped = Math.min(maxStart, Math.max(0, candidate.t));
    if (chosen.every((t) => Math.abs(t - clamped) >= minSeparation)) {
      chosen.push(Number(clamped.toFixed(2)));
    }
  }

  // Ensure coverage of opening/middle/ending even for calm or static-camera clips
  const fallbackAnchors = [
    Math.min(maxStart, Math.max(0, durationSec * 0.08)),
    Math.min(maxStart, durationSec * 0.5),
    Math.min(maxStart, durationSec * 0.82),
    Math.min(maxStart, durationSec * 0.28),
    Math.min(maxStart, durationSec * 0.68),
  ];

  for (const anchor of fallbackAnchors) {
    if (chosen.length >= targetBursts) break;
    const clamped = Number(Math.min(maxStart, Math.max(0, anchor)).toFixed(2));
    if (chosen.every((t) => Math.abs(t - clamped) >= minSeparation * 0.7)) {
      chosen.push(clamped);
    }
  }

  if (chosen.length === 0) {
    chosen.push(0);
  }

  return chosen.sort((a, b) => a - b);
}

function drawTimestampStamp(
  ctx: CanvasRenderingContext2D,
  label: string,
  width: number
): void {
  const fontSize = Math.max(14, Math.round(width * 0.036));
  ctx.font = `600 ${fontSize}px ui-monospace, SFMono-Regular, Menlo, Monaco, monospace`;
  const metrics = ctx.measureText(label);
  const padX = Math.round(fontSize * 0.55);
  const padY = Math.round(fontSize * 0.3);
  const boxW = Math.ceil(metrics.width + padX * 2);
  const boxH = Math.ceil(fontSize + padY * 2);
  const x = 10;
  const y = 10;

  ctx.fillStyle = 'rgba(0, 0, 0, 0.78)';
  ctx.fillRect(x, y, boxW, boxH);
  ctx.strokeStyle = 'rgba(229, 169, 60, 0.85)';
  ctx.lineWidth = 1.5;
  ctx.strokeRect(x, y, boxW, boxH);

  ctx.fillStyle = '#FFFFFF';
  ctx.textBaseline = 'top';
  ctx.fillText(label, x + padX, y + padY);
}

export async function extractBurstFramesFromVideo(
  file: File,
  onProgress?: (message: string) => void
): Promise<VideoFrameExtractionResult> {
  const objectUrl = URL.createObjectURL(file);
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.preload = 'auto';
  video.crossOrigin = 'anonymous';
  video.src = objectUrl;

  try {
    onProgress?.('Loading video metadata…');
    video.load();
    await waitForMetadata(video);

    const durationSec = video.duration;
    const rawW = video.videoWidth || 720;
    const rawH = video.videoHeight || 1280;

    // Small thumbnail canvas for fast visual-change detection
    const scanMax = 96;
    const scanScale = Math.min(1, scanMax / Math.max(rawW, rawH));
    const scanW = Math.max(16, Math.round(rawW * scanScale));
    const scanH = Math.max(16, Math.round(rawH * scanScale));
    const scanCanvas = document.createElement('canvas');
    scanCanvas.width = scanW;
    scanCanvas.height = scanH;
    const scanCtx = scanCanvas.getContext('2d', { willReadFrequently: true });
    if (!scanCtx) {
      throw new Error('Could not initialize 2D canvas context for frame analysis.');
    }

    // Scan evenly spaced points to detect big visual changes (cuts, motion bursts, transitions)
    const sampleCount = Math.max(6, Math.min(20, Math.round(durationSec * 1.2) + 4));
    const changes: Array<{ t: number; diff: number }> = [];
    let prevPixels: Uint8ClampedArray | null = null;

    onProgress?.(`Scanning ${sampleCount} points for visual changes…`);
    for (let i = 0; i < sampleCount; i += 1) {
      const t = (durationSec * i) / Math.max(1, sampleCount);
      try {
        await seekVideoTo(video, t);
        scanCtx.drawImage(video, 0, 0, scanW, scanH);
        const img = scanCtx.getImageData(0, 0, scanW, scanH).data;
        if (prevPixels) {
          const diff = computeFrameDiff(prevPixels, img);
          // Slightly back up from the detected peak so the 0.1s burst captures before + across the change
          changes.push({ t: Math.max(0, t - 0.15), diff });
        }
        prevPixels = img;
      } catch {
        // Skip isolated seek glitches and continue
      }
    }

    const burstTimestamps = selectBurstTimestamps(durationSec, changes);

    // Output frame canvas sized reasonably for mobile upload speed + detail
    const outScale = Math.min(1, MAX_FRAME_DIM / Math.max(rawW, rawH));
    const outW = Math.max(120, Math.round(rawW * outScale));
    const outH = Math.max(120, Math.round(rawH * outScale));
    const outCanvas = document.createElement('canvas');
    outCanvas.width = outW;
    outCanvas.height = outH;
    const outCtx = outCanvas.getContext('2d');
    if (!outCtx) {
      throw new Error('Could not initialize 2D canvas context for frame extraction.');
    }

    const frames: ExtractedVideoFrame[] = [];
    const safeMaxT = Math.max(0, durationSec - 0.02);

    for (let b = 0; b < burstTimestamps.length; b += 1) {
      const baseT = burstTimestamps[b];
      onProgress?.(
        `Extracting burst ${b + 1}/${burstTimestamps.length} at ${formatTimestamp(baseT)}…`
      );
      for (let f = 0; f < BURST_FRAMES_COUNT; f += 1) {
        const targetT = Math.min(safeMaxT, Number((baseT + f * BURST_STEP_SEC).toFixed(3)));
        await seekVideoTo(video, targetT);
        outCtx.drawImage(video, 0, 0, outW, outH);
        const label = `B${b + 1}F${f + 1} · ${formatTimestamp(targetT)}`;
        drawTimestampStamp(outCtx, label, outW);

        const dataUrl = outCanvas.toDataURL('image/jpeg', JPEG_QUALITY);
        const commaIdx = dataUrl.indexOf(',');
        const base64 = commaIdx >= 0 ? dataUrl.slice(commaIdx + 1) : dataUrl;

        frames.push({
          timestampSec: targetT,
          label,
          burstIndex: b + 1,
          frameInBurst: f + 1,
          mimeType: 'image/jpeg',
          base64,
        });
      }
    }

    return {
      durationSec,
      width: rawW,
      height: rawH,
      burstCount: burstTimestamps.length,
      burstTimestamps,
      frames,
    };
  } finally {
    video.pause();
    video.removeAttribute('src');
    video.load();
    URL.revokeObjectURL(objectUrl);
  }
}
