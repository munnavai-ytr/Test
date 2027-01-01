'use client';

import { GoogleGenAI } from '@google/genai';
import { GEMINI_API_TIMEOUT_MS, MAX_SKILL_CHARS } from './constants';
import { maskApiKey } from './gemini-utils';
import type { GeminiApiMethod, SkillMakerErrorDetail } from './types';
import type { ExtractedVideoFrame } from './video-frames';

const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com';
const RESUMABLE_CHUNK_BYTES = 8 * 1024 * 1024; // 8 MB chunks
const CHUNK_TIMEOUT_MS = 120_000; // 2 min per 8 MB chunk for slow mobile links
const CHUNK_MAX_ATTEMPTS = 3;
const FILE_POLL_INTERVAL_MS = 2_500;
const FILE_POLL_TIMEOUT_MS = 300_000; // 5 min for large 200 MB mobile uploads
const MAX_VIDEO_BYTES = 2 * 1024 * 1024 * 1024; // 2 GB Gemini Files API limit
const MAX_ERROR_TEXT_CHARS = 4_000;

export function resolveVideoMimeType(file: File): string {
  const raw = (file.type ?? '').trim().toLowerCase();
  if (raw === 'video/quicktime') return 'video/mov';
  if (raw.startsWith('video/')) return raw;

  const lowerName = file.name.toLowerCase();
  if (lowerName.endsWith('.mov')) return 'video/mov';
  if (lowerName.endsWith('.webm')) return 'video/webm';
  if (lowerName.endsWith('.mpeg')) return 'video/mpeg';
  if (lowerName.endsWith('.mpg')) return 'video/mpg';
  if (lowerName.endsWith('.avi')) return 'video/avi';
  if (lowerName.endsWith('.flv')) return 'video/x-flv';
  if (lowerName.endsWith('.wmv')) return 'video/wmv';
  if (lowerName.endsWith('.3gp') || lowerName.endsWith('.3gpp')) return 'video/3gpp';
  return 'video/mp4';
}

export function redactSecretText(text: string, apiKey?: string): string {
  let out = maskApiKey(text);
  const trimmedKey = apiKey?.trim();
  if (trimmedKey && trimmedKey.length >= 6) {
    const preview =
      trimmedKey.length <= 8
        ? '••••••'
        : `${trimmedKey.slice(0, 4)}••••${trimmedKey.slice(-4)}`;
    out = out.split(trimmedKey).join(preview);
    try {
      const encoded = encodeURIComponent(trimmedKey);
      if (encoded !== trimmedKey) {
        out = out.split(encoded).join(preview);
      }
    } catch {
      // ignore encodeURIComponent edge cases
    }
  }
  if (out.length > MAX_ERROR_TEXT_CHARS) {
    return `${out.slice(0, MAX_ERROR_TEXT_CHARS)}\n…(truncated)`;
  }
  return out;
}

export function sanitizeUrlWithoutKey(rawUrl: string, apiKey?: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    parsed.searchParams.delete('key');
    parsed.searchParams.delete('apiKey');
    parsed.searchParams.delete('api_key');
    return redactSecretText(parsed.toString(), apiKey);
  } catch {
    const stripped = trimmed.replace(/([?&](?:key|apiKey|api_key)=)[^&\s"']+/gi, '');
    return redactSecretText(stripped, apiKey);
  }
}

export class SkillMakerRequestError extends Error {
  detail: SkillMakerErrorDetail;

  constructor(detail: SkillMakerErrorDetail) {
    super(detail.message);
    this.name = 'SkillMakerRequestError';
    this.detail = detail;
  }
}

function buildDetailMessage(detail: Omit<SkillMakerErrorDetail, 'message'>, headline?: string): string {
  const parts: string[] = [];
  if (headline) parts.push(headline);
  parts.push(`step=${detail.step}`);
  if (typeof detail.status === 'number') parts.push(`status=${detail.status}`);
  if (detail.url) parts.push(`url=${detail.url}`);
  const summary = parts.join(' | ');
  if (detail.responseText) {
    return `${summary}\n${detail.responseText}`;
  }
  return summary;
}

export function toSkillMakerError(
  err: unknown,
  fallbackStep: string,
  fallbackUrl: string,
  apiKey?: string
): SkillMakerRequestError {
  if (err instanceof SkillMakerRequestError) {
    const safeUrl = err.detail.url
      ? sanitizeUrlWithoutKey(err.detail.url, apiKey)
      : undefined;
    const safeResp = err.detail.responseText
      ? redactSecretText(err.detail.responseText, apiKey)
      : undefined;
    const safeMsg = redactSecretText(err.detail.message, apiKey);
    return new SkillMakerRequestError({
      ...err.detail,
      url: safeUrl,
      responseText: safeResp,
      message: safeMsg,
    });
  }

  const errObj = (err ?? {}) as {
    status?: unknown;
    statusCode?: unknown;
    code?: unknown;
    url?: unknown;
    message?: unknown;
  };

  const status =
    typeof errObj.status === 'number'
      ? errObj.status
      : typeof errObj.statusCode === 'number'
        ? errObj.statusCode
        : typeof errObj.code === 'number'
          ? errObj.code
          : undefined;

  const rawUrl =
    typeof errObj.url === 'string' && errObj.url.trim()
      ? errObj.url
      : fallbackUrl;
  const cleanUrl = sanitizeUrlWithoutKey(rawUrl, apiKey);

  const rawMsg =
    err instanceof Error
      ? err.message
      : typeof err === 'string'
        ? err
        : (() => {
            try {
              return JSON.stringify(err);
            } catch {
              return String(err);
            }
          })();

  const safeText = redactSecretText(rawMsg, apiKey);
  const detail: SkillMakerErrorDetail = {
    step: fallbackStep,
    url: cleanUrl || undefined,
    status,
    responseText: safeText || undefined,
    message: buildDetailMessage(
      {
        step: fallbackStep,
        url: cleanUrl || undefined,
        status,
        responseText: safeText || undefined,
      },
      `Request failed at ${fallbackStep}`
    ),
  };

  return new SkillMakerRequestError(detail);
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number
): Promise<Response> {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      ...init,
      signal: controller.signal,
    });
  } finally {
    window.clearTimeout(timer);
  }
}

async function readCheckedResponseText(
  res: Response,
  step: string,
  requestUrl: string,
  apiKey?: string
): Promise<{ text: string; cleanUrl: string; status: number }> {
  const cleanUrl = sanitizeUrlWithoutKey(res.url || requestUrl, apiKey);
  let rawText = '';
  try {
    rawText = await res.text();
  } catch (readErr) {
    rawText =
      readErr instanceof Error
        ? `Failed reading response body: ${readErr.message}`
        : 'Failed reading response body.';
  }

  const safeText = redactSecretText(rawText, apiKey);

  if (!res.ok) {
    const detail: SkillMakerErrorDetail = {
      step,
      url: cleanUrl,
      status: res.status,
      responseText: safeText || `(empty ${res.status} ${res.statusText} body)`,
      message: buildDetailMessage(
        {
          step,
          url: cleanUrl,
          status: res.status,
          responseText: safeText || `(empty ${res.status} ${res.statusText} body)`,
        },
        `HTTP ${res.status} ${res.statusText || ''}`.trim()
      ),
    };
    throw new SkillMakerRequestError(detail);
  }

  return { text: rawText, cleanUrl, status: res.status };
}

function parseJsonStrict<T>(
  rawText: string,
  meta: { step: string; cleanUrl: string; status: number },
  apiKey?: string
): T {
  try {
    return JSON.parse(rawText) as T;
  } catch (parseErr) {
    const safeText = redactSecretText(rawText, apiKey);
    const parseReason =
      parseErr instanceof Error ? parseErr.message : 'Invalid JSON response.';
    const detail: SkillMakerErrorDetail = {
      step: meta.step,
      url: meta.cleanUrl,
      status: meta.status,
      responseText: safeText || parseReason,
      message: buildDetailMessage(
        {
          step: meta.step,
          url: meta.cleanUrl,
          status: meta.status,
          responseText: safeText || parseReason,
        },
        `Invalid JSON from ${meta.step}: ${parseReason}`
      ),
    };
    throw new SkillMakerRequestError(detail);
  }
}

function createBrowserGeminiClient(apiKey: string): GoogleGenAI {
  const key = apiKey.trim();
  if (!key) {
    throw new SkillMakerRequestError({
      step: 'auth',
      message: 'A Gemini API key is required for direct browser upload and analysis.',
    });
  }
  return new GoogleGenAI({
    apiKey: key,
    httpOptions: {
      timeout: GEMINI_API_TIMEOUT_MS,
    },
  });
}

function shouldFallbackToGenerateContent(err: unknown): boolean {
  if (!err) return false;
  const rawMsg =
    err instanceof Error
      ? err.message
      : typeof err === 'string'
        ? err
        : (() => {
            try {
              return JSON.stringify(err);
            } catch {
              return String(err);
            }
          })();

  if (
    /API_KEY_INVALID|API key not valid|PERMISSION_DENIED|UNAUTHENTICATED|RESOURCE_EXHAUSTED|\b401\b|\b403\b|\b429\b/i.test(
      rawMsg
    )
  ) {
    return false;
  }

  const errObj = err as { status?: number; statusCode?: number; code?: number };
  const status =
    typeof errObj.status === 'number'
      ? errObj.status
      : typeof errObj.statusCode === 'number'
        ? errObj.statusCode
        : typeof errObj.code === 'number'
          ? errObj.code
          : 0;

  if (status === 404 || status === 405 || status === 501 || status === 400) {
    return true;
  }

  return /interaction|UNIMPLEMENTED|NOT_FOUND|unsupported|not supported|does not support|not available|method not found|unknown model|invalid_argument|is not a function|Cannot read properties of undefined/i.test(
    rawMsg
  );
}

export interface UploadedGeminiFile {
  name: string;
  uri: string;
  mimeType: string;
  state: string;
}

export interface UploadProgressInfo {
  method: 'ai.files.upload' | 'resumable-fetch-8mb';
  pct?: number;
  bytesSent?: number;
  totalBytes?: number;
}

interface RawGeminiFilePayload {
  file?: {
    name?: string;
    uri?: string;
    mimeType?: string;
    state?: string;
    error?: { message?: string };
  };
  name?: string;
  uri?: string;
  mimeType?: string;
  state?: string;
  error?: { message?: string };
}

async function resumableUploadViaFetch8Mb(params: {
  apiKey: string;
  file: File;
  mimeType: string;
  onProgress?: (info: UploadProgressInfo) => void;
}): Promise<UploadedGeminiFile> {
  const { apiKey, file, mimeType } = params;
  const startUrl = `${GEMINI_API_BASE}/upload/v1beta/files`;
  const displayName = (file.name || 'reference-video.mp4').trim().slice(0, 120);

  params.onProgress?.({
    method: 'resumable-fetch-8mb',
    pct: 0,
    bytesSent: 0,
    totalBytes: file.size,
  });

  // 1. Initiate resumable session
  let startRes: Response;
  try {
    startRes = await fetchWithTimeout(
      startUrl,
      {
        method: 'POST',
        headers: {
          'x-goog-api-key': apiKey,
          'X-Goog-Upload-Protocol': 'resumable',
          'X-Goog-Upload-Command': 'start',
          'X-Goog-Upload-Header-Content-Length': String(file.size),
          'X-Goog-Upload-Header-Content-Type': mimeType,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ file: { displayName } }),
      },
      CHUNK_TIMEOUT_MS
    );
  } catch (networkErr) {
    throw toSkillMakerError(networkErr, 'upload_start', startUrl, apiKey);
  }

  const startMeta = await readCheckedResponseText(
    startRes,
    'upload_start',
    startUrl,
    apiKey
  );

  const sessionUrl = (
    startRes.headers.get('x-goog-upload-url') ??
    startRes.headers.get('X-Goog-Upload-URL') ??
    ''
  ).trim();

  if (!sessionUrl) {
    throw new SkillMakerRequestError({
      step: 'upload_start',
      url: startMeta.cleanUrl,
      status: startMeta.status,
      responseText:
        redactSecretText(startMeta.text, apiKey) ||
        'Gemini Files API did not expose x-goog-upload-url header.',
      message: buildDetailMessage(
        {
          step: 'upload_start',
          url: startMeta.cleanUrl,
          status: startMeta.status,
          responseText:
            redactSecretText(startMeta.text, apiKey) ||
            'Gemini Files API did not expose x-goog-upload-url header.',
        },
        'Resumable upload session URL missing'
      ),
    });
  }

  // 2. Upload file in 8 MB Blob slices (keeps mobile RAM usage bounded even at 200 MB+)
  let offset = 0;
  let chunkIndex = 0;
  const totalChunks = Math.max(1, Math.ceil(file.size / RESUMABLE_CHUNK_BYTES));
  let finalResponseText = '';
  let finalStatus = 200;
  let finalCleanUrl = sanitizeUrlWithoutKey(sessionUrl, apiKey);

  while (offset < file.size) {
    chunkIndex += 1;
    const chunkSize = Math.min(RESUMABLE_CHUNK_BYTES, file.size - offset);
    const isFinal = offset + chunkSize >= file.size;
    const chunkBlob = file.slice(offset, offset + chunkSize);
    const command = isFinal ? 'upload, finalize' : 'upload';
    const stepLabel = `upload_chunk (${chunkIndex}/${totalChunks})`;

    let chunkResponse: { text: string; cleanUrl: string; status: number } | null = null;
    let uploadStatusHeader = '';
    let lastChunkErr: SkillMakerRequestError | null = null;

    for (let attempt = 1; attempt <= CHUNK_MAX_ATTEMPTS; attempt += 1) {
      try {
        const res = await fetchWithTimeout(
          sessionUrl,
          {
            method: 'POST',
            headers: {
              'x-goog-api-key': apiKey,
              'X-Goog-Upload-Offset': String(offset),
              'X-Goog-Upload-Command': command,
            },
            body: chunkBlob,
          },
          CHUNK_TIMEOUT_MS
        );

        chunkResponse = await readCheckedResponseText(
          res,
          stepLabel,
          sessionUrl,
          apiKey
        );
        uploadStatusHeader = (
          res.headers.get('x-goog-upload-status') ?? ''
        )
          .trim()
          .toLowerCase();
        lastChunkErr = null;
        break;
      } catch (err) {
        const wrapped = toSkillMakerError(err, stepLabel, sessionUrl, apiKey);
        lastChunkErr = wrapped;
        const st = wrapped.detail.status;
        const retryable =
          st === undefined || st >= 500 || st === 429 || st === 408;
        if (!retryable || attempt >= CHUNK_MAX_ATTEMPTS) {
          throw wrapped;
        }
        await new Promise((r) => window.setTimeout(r, attempt * 1_200));
      }
    }

    if (lastChunkErr || !chunkResponse) {
      throw (
        lastChunkErr ??
        new SkillMakerRequestError({
          step: stepLabel,
          url: sanitizeUrlWithoutKey(sessionUrl, apiKey),
          message: `Chunk upload failed at ${stepLabel}.`,
        })
      );
    }

    if (uploadStatusHeader === 'cancelled') {
      throw new SkillMakerRequestError({
        step: stepLabel,
        url: chunkResponse.cleanUrl,
        status: chunkResponse.status,
        responseText:
          redactSecretText(chunkResponse.text, apiKey) ||
          'Upload cancelled by Gemini server (x-goog-upload-status: cancelled).',
        message: buildDetailMessage(
          {
            step: stepLabel,
            url: chunkResponse.cleanUrl,
            status: chunkResponse.status,
            responseText:
              redactSecretText(chunkResponse.text, apiKey) ||
              'Upload cancelled by Gemini server.',
          },
          'Upload cancelled'
        ),
      });
    }

    offset += chunkSize;
    params.onProgress?.({
      method: 'resumable-fetch-8mb',
      pct: Math.min(100, Math.round((offset / file.size) * 100)),
      bytesSent: offset,
      totalBytes: file.size,
    });

    if (isFinal || uploadStatusHeader === 'final') {
      finalResponseText = chunkResponse.text;
      finalStatus = chunkResponse.status;
      finalCleanUrl = chunkResponse.cleanUrl;
      break;
    }
  }

  const parsed = parseJsonStrict<RawGeminiFilePayload>(
    finalResponseText,
    {
      step: 'upload_finalize',
      cleanUrl: finalCleanUrl,
      status: finalStatus,
    },
    apiKey
  );

  const fileObj = parsed.file ?? parsed;
  const name = (fileObj.name ?? '').trim();
  if (!name) {
    throw new SkillMakerRequestError({
      step: 'upload_finalize',
      url: finalCleanUrl,
      status: finalStatus,
      responseText: redactSecretText(finalResponseText, apiKey),
      message: buildDetailMessage(
        {
          step: 'upload_finalize',
          url: finalCleanUrl,
          status: finalStatus,
          responseText: redactSecretText(finalResponseText, apiKey),
        },
        'Upload finalized without a Gemini file name'
      ),
    });
  }

  return {
    name,
    uri: (fileObj.uri ?? '').trim(),
    mimeType: (fileObj.mimeType ?? mimeType).trim() || mimeType,
    state: String(fileObj.state ?? 'PROCESSING').toUpperCase(),
  };
}

export async function uploadVideoAndWaitActive(params: {
  apiKey: string;
  file: File;
  mimeType: string;
  onStatus?: (
    state: 'uploading' | 'processing' | 'active',
    fileState?: string,
    uri?: string,
    name?: string,
    progress?: UploadProgressInfo
  ) => void;
}): Promise<{
  file: UploadedGeminiFile;
  uploadMethod: 'ai.files.upload' | 'resumable-fetch-8mb';
}> {
  const apiKey = params.apiKey.trim();
  if (!apiKey) {
    throw new SkillMakerRequestError({
      step: 'auth',
      message: 'Enter and save your Gemini API key before making a skill.',
    });
  }

  if (params.file.size <= 0) {
    throw new SkillMakerRequestError({
      step: 'upload_validate',
      message: `Video file "${params.file.name}" is empty (0 bytes).`,
    });
  }

  if (params.file.size > MAX_VIDEO_BYTES) {
    throw new SkillMakerRequestError({
      step: 'upload_validate',
      message: `Video file "${params.file.name}" exceeds Gemini Files API 2 GB limit.`,
    });
  }

  let uploadMethod: 'ai.files.upload' | 'resumable-fetch-8mb' = 'ai.files.upload';
  let uploadedFile: UploadedGeminiFile | null = null;

  params.onStatus?.('uploading', undefined, undefined, undefined, {
    method: 'ai.files.upload',
    bytesSent: 0,
    totalBytes: params.file.size,
  });

  // Attempt 1: @google/genai browser SDK ai.files.upload
  try {
    const ai = createBrowserGeminiClient(apiKey);
    const sdkFile = await ai.files.upload({
      file: params.file,
      config: {
        mimeType: params.mimeType,
        displayName: params.file.name.slice(0, 120),
      },
    });

    const sdkName = (sdkFile.name ?? '').trim();
    if (!sdkName) {
      throw new Error('ai.files.upload completed without returning a file name.');
    }

    uploadedFile = {
      name: sdkName,
      uri: (sdkFile.uri ?? '').trim(),
      mimeType: (sdkFile.mimeType ?? params.mimeType).trim() || params.mimeType,
      state: String(sdkFile.state ?? 'PROCESSING').toUpperCase(),
    };

    params.onStatus?.('uploading', uploadedFile.state, uploadedFile.uri, uploadedFile.name, {
      method: 'ai.files.upload',
      pct: 100,
      bytesSent: params.file.size,
      totalBytes: params.file.size,
    });
  } catch {
    // Fallback to Gemini Files API resumable upload with fetch in 8 MB chunks
    uploadMethod = 'resumable-fetch-8mb';
    uploadedFile = await resumableUploadViaFetch8Mb({
      apiKey,
      file: params.file,
      mimeType: params.mimeType,
      onProgress: (progress) => {
        params.onStatus?.('uploading', undefined, undefined, undefined, progress);
      },
    });
  }

  let fileName = uploadedFile.name.trim();
  let uri = uploadedFile.uri.trim();
  let resolvedMime = uploadedFile.mimeType.trim() || params.mimeType;
  let state = uploadedFile.state.trim().toUpperCase();
  const deadline = Date.now() + FILE_POLL_TIMEOUT_MS;

  // Normalize resource path (e.g., files/abc123)
  const resourcePath = fileName.startsWith('files/') ? fileName : `files/${fileName}`;
  const pollUrl = `${GEMINI_API_BASE}/v1beta/${resourcePath}`;

  while (state !== 'ACTIVE') {
    if (state === 'FAILED') {
      throw new SkillMakerRequestError({
        step: 'file_poll',
        url: sanitizeUrlWithoutKey(pollUrl, apiKey),
        message: `Gemini file processing ended with state FAILED for "${params.file.name}".`,
      });
    }

    if (Date.now() > deadline) {
      throw new SkillMakerRequestError({
        step: 'file_poll',
        url: sanitizeUrlWithoutKey(pollUrl, apiKey),
        message: `Timed out waiting for uploaded video "${params.file.name}" to become ACTIVE (last state: ${state}).`,
      });
    }

    params.onStatus?.('processing', state, uri, fileName, {
      method: uploadMethod,
      pct: 100,
      bytesSent: params.file.size,
      totalBytes: params.file.size,
    });

    await new Promise((r) => window.setTimeout(r, FILE_POLL_INTERVAL_MS));

    let pollRes: Response;
    try {
      pollRes = await fetchWithTimeout(
        pollUrl,
        {
          method: 'GET',
          headers: {
            'x-goog-api-key': apiKey,
          },
          cache: 'no-store',
        },
        30_000
      );
    } catch (networkErr) {
      throw toSkillMakerError(networkErr, 'file_poll', pollUrl, apiKey);
    }

    const pollMeta = await readCheckedResponseText(
      pollRes,
      'file_poll',
      pollUrl,
      apiKey
    );
    const pollData = parseJsonStrict<RawGeminiFilePayload>(
      pollMeta.text,
      {
        step: 'file_poll',
        cleanUrl: pollMeta.cleanUrl,
        status: pollMeta.status,
      },
      apiKey
    );

    const payload = pollData.file ?? pollData;
    state = String(payload.state ?? 'PROCESSING').toUpperCase();
    fileName = (payload.name ?? fileName).trim();
    uri = (payload.uri ?? uri).trim();
    resolvedMime = (payload.mimeType ?? resolvedMime).trim() || resolvedMime;

    if (state === 'FAILED') {
      const apiErrMsg = payload.error?.message;
      const errBody = apiErrMsg || redactSecretText(pollMeta.text, apiKey);
      throw new SkillMakerRequestError({
        step: 'file_poll',
        url: pollMeta.cleanUrl,
        status: pollMeta.status,
        responseText: errBody,
        message: buildDetailMessage(
          {
            step: 'file_poll',
            url: pollMeta.cleanUrl,
            status: pollMeta.status,
            responseText: errBody,
          },
          `Gemini file processing failed for "${params.file.name}"`
        ),
      });
    }
  }

  if (!uri) {
    throw new SkillMakerRequestError({
      step: 'file_poll',
      url: sanitizeUrlWithoutKey(pollUrl, apiKey),
      message: 'Uploaded file became ACTIVE but did not return a file URI.',
    });
  }

  params.onStatus?.('active', state, uri, fileName, {
    method: uploadMethod,
    pct: 100,
    bytesSent: params.file.size,
    totalBytes: params.file.size,
  });

  return {
    file: { name: fileName, uri, mimeType: resolvedMime, state },
    uploadMethod,
  };
}

export async function analyzeReferenceVideoClient(params: {
  apiKey: string;
  modelId: string;
  fileName: string;
  uploadedFile: UploadedGeminiFile;
  durationSec: number;
  width: number;
  height: number;
  frames: ExtractedVideoFrame[];
  videoIndex: number;
  totalVideos: number;
}): Promise<{ text: string; apiMethod: GeminiApiMethod }> {
  const apiKey = params.apiKey.trim();
  const modelId = params.modelId.trim();
  const ai = createBrowserGeminiClient(apiKey);

  const systemInstruction = `You are a senior motion-design analyst reverse-engineering visual style from a reference video for a deterministic 720x1280 (9:16), silent, HTML5 Canvas 2D / Three.js video renderer.

CRITICAL RULES:
- Extract the VISUAL STYLE ONLY. NEVER copy or transcribe the reference video's literal words, slogans, brand names, logos, watermarks, or copyrighted characters.
- Produce CONCRETE, measurable values (exact hex codes, pixel sizes for a 720x1280 frame, percentages, cubic-bezier/easing curves, durations in seconds, angles, zoom ratios, opacity, blur/glow radii).
- Pay special attention to the 0.1s-spaced frame bursts (stamped with timestamps) to measure exact motion curves, acceleration, cut duration, anticipation, overshoot, settle, and transition timing.
- Explicitly note anything code/Canvas/Three.js CANNOT reproduce natively (e.g., real live-action footage, realistic human faces/hands, licensed photos, lens optics) and specify the closest procedural Canvas 2D / Three.js substitute.
- Ignore audio/music/voiceover completely (output videos are strictly silent).`;

  const promptText = `Analyze reference video ${params.videoIndex + 1} of ${params.totalVideos} ("${params.fileName}", ${params.durationSec.toFixed(2)}s, ${params.width}x${params.height}).

Attached:
1. Full uploaded video via Gemini Files API.
2. ${params.frames.length} extracted burst frames (6 frames spaced 0.1s apart at each key visual change, stamped with timestamps).

Output a structured Markdown style breakdown covering EVERY section below with concrete numeric values:
1. **Visual Identity Summary** (2-3 sentences describing mood, genre, aesthetic — no reference text/brands/characters)
2. **Color Palette** (exact #HEX codes with roles: background, primary surface, secondary surface, primary ink, muted ink, accent(s), highlights, shadows, gradients + stop angles/positions)
3. **Typography** (font family style, weights, sizes scaled to 720x1280, tracking, line-height, alignment, safe margins, text reveal/mask behavior, Bengali compatibility notes if relevant)
4. **Layout & Composition** (grid, anchor zones, framing margins in px for 720x1280, negative space %, layer hierarchy back-to-front)
5. **Camera Language** (angles, framing, push-in/pull-out/pan/tilt/orbit moves, zoom ratios, focal feel, depth-of-field/parallax ratios)
6. **Motion & Easing (Measured from 0.1s Bursts)** (cite burst timestamps! exact entry/hold/exit timings in seconds, easing curves e.g. cubic-bezier, overshoot/bounce %, stagger delays, micro-drift/idle motion, motion blur feel)
7. **Transitions** (every observed cut/wipe/match-cut/zoom-through/flash/dissolve with exact frame/second duration and visual mechanics)
8. **Textures, Lighting & Effects** (grain opacity/scale, halftones, vignettes, glow/bloom radii, chromatic aberration, shadows, specular highlights, color grading curves)
9. **Shot Structure & Pacing** (shot lengths in seconds, rhythm pattern, visual beats per 10s, hook/build/payoff cadence)
10. **Do / Don't List** (strict aesthetic rules specific to this video)
11. **Non-Reproducible Elements & Procedural Substitutes** (real footage, people, photography, complex textures -> closest Canvas 2D or Three.js substitute)`;

  const interactionInput: Array<Record<string, unknown>> = [
    {
      type: 'video',
      uri: params.uploadedFile.uri,
      mime_type: params.uploadedFile.mimeType,
    },
    { type: 'text', text: promptText },
  ];

  const generateContentParts: Array<Record<string, unknown>> = [
    {
      fileData: {
        fileUri: params.uploadedFile.uri,
        mimeType: params.uploadedFile.mimeType,
      },
    },
    { text: promptText },
  ];

  for (const frame of params.frames) {
    if (!frame || typeof frame.base64 !== 'string' || !frame.base64) continue;
    const mime =
      (frame.mimeType as string) === 'image/png' ? 'image/png' : 'image/jpeg';
    const label = String(frame.label ?? '').slice(0, 60);
    const t = Number(frame.timestampSec) || 0;
    const caption = `Frame ${label} (burst ${Number(frame.burstIndex) || 1}, step ${Number(frame.frameInBurst) || 1}/6, t=${t.toFixed(2)}s):`;

    interactionInput.push({ type: 'text', text: caption });
    interactionInput.push({
      type: 'image',
      mime_type: mime,
      data: frame.base64,
    });

    generateContentParts.push({ text: caption });
    generateContentParts.push({
      inlineData: {
        mimeType: mime,
        data: frame.base64,
      },
    });
  }

  const interactionsUrl = `${GEMINI_API_BASE}/v1beta/interactions`;
  const generateContentUrl = `${GEMINI_API_BASE}/v1beta/models/${encodeURIComponent(modelId)}:generateContent`;

  try {
    const interaction = await ai.interactions.create({
      model: modelId,
      system_instruction: systemInstruction,
      input: interactionInput as unknown as Parameters<
        typeof ai.interactions.create
      >[0]['input'],
      store: false,
    });

    const text = interaction.output_text?.trim() ?? '';
    if (!text) {
      const status = String(
        (interaction as { status?: string }).status ?? 'unknown'
      );
      throw new SkillMakerRequestError({
        step: 'analyze',
        url: interactionsUrl,
        responseText: `Gemini returned an empty analysis (status: ${status}).`,
        message: `Gemini returned an empty analysis (status: ${status}).`,
      });
    }

    return { text, apiMethod: 'interactions.create' };
  } catch (interactionsErr) {
    if (!shouldFallbackToGenerateContent(interactionsErr)) {
      throw toSkillMakerError(interactionsErr, 'analyze', interactionsUrl, apiKey);
    }

    try {
      const response = await ai.models.generateContent({
        model: modelId,
        contents: [
          {
            role: 'user',
            parts: generateContentParts,
          },
        ] as unknown as Parameters<typeof ai.models.generateContent>[0]['contents'],
        config: {
          systemInstruction,
        },
      });

      const text = response.text?.trim() ?? '';
      if (!text) {
        throw new SkillMakerRequestError({
          step: 'analyze',
          url: generateContentUrl,
          responseText: 'Gemini returned an empty analysis from generateContent.',
          message: 'Gemini returned an empty analysis from generateContent.',
        });
      }

      return { text, apiMethod: 'models.generateContent' };
    } catch (fallbackErr) {
      throw toSkillMakerError(fallbackErr, 'analyze', generateContentUrl, apiKey);
    }
  }
}

function cleanSkillText(raw: string): string {
  let text = raw.trim();
  if (text.startsWith('```')) {
    const lines = text.split(/\r?\n/);
    if (
      /^```(markdown|md)?$/i.test(lines[0].trim()) &&
      lines[lines.length - 1].trim() === '```'
    ) {
      text = lines.slice(1, -1).join('\n').trim();
    }
  }
  if (text.length > MAX_SKILL_CHARS) {
    text = text.slice(0, MAX_SKILL_CHARS - 1).trim();
  }
  return text;
}

function extractSkillName(markdown: string, desiredName?: string): string {
  if (desiredName?.trim()) return desiredName.trim();
  const heading = markdown.match(/^#\s+(.+)$/m);
  if (heading?.[1]) {
    return heading[1].replace(/[*_`]/g, '').trim().slice(0, 60) || 'Custom Skill';
  }
  return 'Custom Skill';
}

export async function mergeAnalysesIntoSkillMdClient(params: {
  apiKey: string;
  modelId: string;
  desiredName?: string;
  analyses: Array<{ fileName: string; durationSec: number; analysis: string }>;
}): Promise<{ skillName: string; content: string; apiMethod: GeminiApiMethod }> {
  const apiKey = params.apiKey.trim();
  const modelId = params.modelId.trim();
  const desiredName = params.desiredName?.trim().slice(0, 80);
  const ai = createBrowserGeminiClient(apiKey);

  const systemInstruction = `You are a master creative director writing a production-ready \`skill.md\` specification directly consumed by an AI video code generator that renders **720x1280 (9:16), silent, deterministic HTML5 Canvas 2D or Three.js (three@0.160.0)** videos.

CRITICAL REQUIREMENTS:
1. Merge the provided video style breakdown(s) into ONE cohesive, self-contained \`skill.md\`.
   - When multiple videos are provided: **shared traits become STRICT REQUIRED RULES**; **differences between videos become clearly labeled VARIANTS** (e.g. Variant A, Variant B).
2. Use **concrete, implementable values** everywhere: exact hex codes, pixel dimensions for 720x1280, exact margins, font weights/sizes/tracking, angles, zoom ratios, easing curves (cubic-bezier / math formula), exact durations in seconds, stagger timings, transition mechanics, grain/glow/shadow opacities and radii.
3. Must be **directly usable by our 720x1280 silent Canvas 2D or Three.js renderer**:
   - Explicitly specify whether Canvas 2D or Three.js is recommended (or which elements use each).
   - No audio, no ffmpeg, no Node/Python tools, no external images/video URLs, deterministic \`render(t)\` only (no Math.random/Date).
   - Include safe margins and Bengali (\`Noto Sans Bengali\`) typography handling notes so any user script renders cleanly.
4. Include a dedicated section **"What Code Cannot Reproduce & Closest Procedural Substitutes"** (e.g., real footage, human faces/actors, complex photography, licensed assets -> procedural silhouettes, shader/gradient backdrops, geometric rigs, animated grain overlays).
5. **Copy the STYLE ONLY** — never copy any reference text, slogans, brand names, logos, watermarks, or specific characters.
6. Keep the total Markdown strictly **under ${MAX_SKILL_CHARS.toLocaleString()} characters** (aim for rich, concrete, concise 8,000–24,000 characters).
7. Output clean Markdown ONLY — start with a \`# <Style Name>\` heading on the very first line (no surrounding markdown code fence).`;

  const mergedSource = params.analyses
    .map(
      (a, i) =>
        `## Reference Video ${i + 1}: ${String(a.fileName ?? 'video').slice(0, 120)} (${(Number(a.durationSec) || 0).toFixed(2)}s)\n\n${String(a.analysis ?? '')}`
    )
    .join('\n\n---\n\n');

  const prompt = `${
    desiredName
      ? `Suggested skill name: "${desiredName}"\n\n`
      : 'Invent a short, descriptive, original style name (2-5 words, no brand names).\n\n'
  }Merge the following ${params.analyses.length} reference video analysis report(s) into ONE complete, concrete \`skill.md\` with these required sections:

# <Style Name>
- **Renderer Recommendation** (Canvas 2D or Three.js, 720x1280, silent, deterministic)
- **Strict Rules (Shared Traits)** ${params.analyses.length > 1 ? '(traits present across references)' : '(core defining invariants)'}
- **Style Variants** ${params.analyses.length > 1 ? '(clear options where references differ)' : '(optional controlled sub-variations)'}
- **Color Palette (Hex Codes)**
- **Typography (720x1280 & Bengali-Safe)**
- **Layout & Safe-Margin Grid**
- **Camera (Angles, Moves, Zoom, Framing)**
- **Motion & Easing (Timings & Formulas)**
- **Transitions (Mechanics & Durations)**
- **Textures, Lighting & Effects**
- **Shot Structure & Pacing**
- **Do / Don't List**
- **What Code Cannot Reproduce & Closest Substitutes**

Source analyses:

${mergedSource}`;

  const interactionsUrl = `${GEMINI_API_BASE}/v1beta/interactions`;
  const generateContentUrl = `${GEMINI_API_BASE}/v1beta/models/${encodeURIComponent(modelId)}:generateContent`;

  try {
    const interaction = await ai.interactions.create({
      model: modelId,
      system_instruction: systemInstruction,
      input: prompt,
      store: false,
    });

    const rawText = interaction.output_text?.trim() ?? '';
    if (!rawText) {
      const status = String(
        (interaction as { status?: string }).status ?? 'unknown'
      );
      throw new SkillMakerRequestError({
        step: 'merge',
        url: interactionsUrl,
        responseText: `Gemini returned an empty response during merge (status: ${status}).`,
        message: `Gemini returned an empty response during merge (status: ${status}).`,
      });
    }

    const content = cleanSkillText(rawText);
    return {
      skillName: extractSkillName(content, desiredName),
      content,
      apiMethod: 'interactions.create',
    };
  } catch (interactionsErr) {
    if (!shouldFallbackToGenerateContent(interactionsErr)) {
      throw toSkillMakerError(interactionsErr, 'merge', interactionsUrl, apiKey);
    }

    try {
      const response = await ai.models.generateContent({
        model: modelId,
        contents: prompt,
        config: {
          systemInstruction,
        },
      });

      const rawText = response.text?.trim() ?? '';
      if (!rawText) {
        throw new SkillMakerRequestError({
          step: 'merge',
          url: generateContentUrl,
          responseText: 'Gemini returned an empty response from generateContent during merge.',
          message: 'Gemini returned an empty response from generateContent during merge.',
        });
      }

      const content = cleanSkillText(rawText);
      return {
        skillName: extractSkillName(content, desiredName),
        content,
        apiMethod: 'models.generateContent',
      };
    } catch (fallbackErr) {
      throw toSkillMakerError(fallbackErr, 'merge', generateContentUrl, apiKey);
    }
  }
}
