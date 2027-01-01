'use client';

import { GoogleGenAI } from '@google/genai';
import { GEMINI_API_TIMEOUT_MS, MAX_SKILL_CHARS } from './constants';
import { maskApiKey } from './gemini-utils';
import type {
  GeminiApiMethod,
  SkillMakerErrorCategory,
  SkillMakerErrorDetail,
  SkillMakerStageKey,
} from './types';
import type { ExtractedVideoFrame } from './video-frames';

const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com';
const RESUMABLE_CHUNK_BYTES = 8 * 1024 * 1024; // 8 MB slices for low mobile RAM
const DIRECT_RESUMABLE_THRESHOLD_BYTES = 16 * 1024 * 1024; // >16 MB skips single-shot SDK upload
const CHUNK_TIMEOUT_MS = 120_000;
const CHUNK_MAX_ATTEMPTS = 3;
const API_TRANSIENT_MAX_ATTEMPTS = 2;
const FILE_POLL_INTERVAL_MS = 2_500;
const FILE_POLL_TIMEOUT_MS = 300_000;
const MAX_VIDEO_BYTES = 2 * 1024 * 1024 * 1024; // 2 GB Gemini Files API limit
const MAX_ERROR_TEXT_CHARS = 4_000;
const MIN_ANALYSIS_CHARS = 250;
const MIN_SKILL_CHARS = 400;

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

export interface ErrorClassification {
  category: SkillMakerErrorCategory;
  retryable: boolean;
  userHint: string;
}

export function classifySkillMakerError(params: {
  step?: string;
  stage?: SkillMakerStageKey;
  status?: number;
  text?: string;
}): ErrorClassification {
  const step = (params.step ?? '').toLowerCase();
  const stage = params.stage;
  const status = params.status;
  const msg = (params.text ?? '').toLowerCase();

  if (stage === 'save' || step.includes('save') || /localstorage.*quota|storage.*full/i.test(msg)) {
    return {
      category: 'storage_failed',
      retryable: true,
      userHint:
        'Your generated skill.md is safely preserved. Delete an older saved skill or download it, then tap Retry to save without regenerating.',
    };
  }

  if (step === 'lock' || /another tab|already being processed/i.test(msg)) {
    return {
      category: 'locked',
      retryable: true,
      userHint: 'Wait for the other tab or run to finish, then tap Retry.',
    };
  }

  if (step === 'auth' || /api key is required/i.test(msg)) {
    return {
      category: 'auth',
      retryable: false,
      userHint: 'Add your Gemini API key via the API Key button, then tap Retry.',
    };
  }

  if (
    /api_key_invalid|api key not valid|invalid api key|unauthenticated|permission_denied/i.test(
      msg
    ) ||
    status === 401 ||
    (status === 403 && !/file.*not.*found|expired/i.test(msg))
  ) {
    return {
      category: 'invalid_api_key',
      retryable: false,
      userHint:
        'Check or replace your Gemini API key via the API Key button, then tap Retry. Completed stages stay saved.',
    };
  }

  if (/quota|billing|daily limit|exceeded your current quota/i.test(msg)) {
    return {
      category: 'quota_exceeded',
      retryable: false,
      userHint:
        'Gemini API quota is exhausted for this key or model. Switch models or check billing/quota, then tap Retry to resume from this checkpoint.',
    };
  }

  if (/resource_exhausted|rate limit|too many requests/i.test(msg) || status === 429) {
    return {
      category: 'rate_limit',
      retryable: true,
      userHint:
        'Temporary Gemini rate limit hit. Wait a moment and tap Retry to resume from this exact stage.',
    };
  }

  if (
    /expired|file.*not found|files\/.*404|deleted/i.test(msg) ||
    (stage === 'analyze' && status === 404 && /file/i.test(msg)) ||
    (step === 'file_poll' && status === 404)
  ) {
    return {
      category: 'expired_file',
      retryable: true,
      userHint:
        'The uploaded Gemini video resource expired or was removed. Retry will re-upload only this video and reuse all other completed work.',
    };
  }

  if (
    (/model.*not found|unknown model|not supported for generate|invalid.*model/i.test(msg) ||
      (status === 404 && /model/i.test(msg))) &&
    stage !== 'upload'
  ) {
    return {
      category: 'invalid_model',
      retryable: false,
      userHint:
        'Pick a supported Gemini model that handles video input, then tap Retry to resume from this stage.',
    };
  }

  if (/empty response|empty analysis|returned an empty/i.test(msg)) {
    return {
      category: 'empty_response',
      retryable: true,
      userHint:
        'Gemini returned an empty response. Tap Retry to repeat only this step.',
    };
  }

  if (stage === 'processing' || step === 'file_poll' || /state failed/i.test(msg)) {
    return {
      category: 'processing_failed',
      retryable: true,
      userHint:
        'Gemini could not finish processing the uploaded video. Tap Retry to re-check or re-upload only this video.',
    };
  }

  if (stage === 'frames' || step.includes('frame')) {
    return {
      category: 'frame_extract_failed',
      retryable: true,
      userHint:
        'Browser frame extraction failed (codec/seek issue or low memory). Tap Retry; completed uploads stay saved.',
    };
  }

  if (stage === 'analysis_validate' || stage === 'skill_validate' || step.includes('validate')) {
    return {
      category: 'validation_failed',
      retryable: true,
      userHint:
        'Output was incomplete or failed quality validation. Tap Retry to regenerate only this stage.',
    };
  }

  if (stage === 'merge' || step === 'merge') {
    return {
      category: 'merge_failed',
      retryable: true,
      userHint:
        'Skill merging failed, but all video analyses are safely saved. Tap Retry to repeat only the merge.',
    };
  }

  if (
    stage === 'upload' ||
    step.startsWith('upload_') ||
    /upload cancelled|session url missing/i.test(msg)
  ) {
    return {
      category: 'upload_interrupted',
      retryable: true,
      userHint:
        'Video upload was interrupted. Check your connection and tap Retry — only this video will be uploaded.',
    };
  }

  if (
    /failed to fetch|networkerror|aborted|timeout|timed out|offline|load failed|connection/i.test(
      msg
    ) ||
    (typeof status === 'number' && (status === 0 || status === 408 || status >= 500))
  ) {
    return {
      category: 'network',
      retryable: true,
      userHint:
        'Temporary network or timeout error. Your checkpoint is saved — tap Retry when connected.',
    };
  }

  return {
    category: 'unknown',
    retryable: true,
    userHint: 'Tap Retry to resume from the last completed checkpoint.',
  };
}

export class SkillMakerRequestError extends Error {
  detail: SkillMakerErrorDetail;

  constructor(detail: SkillMakerErrorDetail) {
    super(detail.message);
    this.name = 'SkillMakerRequestError';
    this.detail = detail;
  }
}

function buildDetailMessage(
  detail: Omit<SkillMakerErrorDetail, 'message'>,
  headline?: string
): string {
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
  apiKey?: string,
  stage?: SkillMakerStageKey
): SkillMakerRequestError {
  if (err instanceof SkillMakerRequestError) {
    const safeUrl = err.detail.url
      ? sanitizeUrlWithoutKey(err.detail.url, apiKey)
      : undefined;
    const safeResp = err.detail.responseText
      ? redactSecretText(err.detail.responseText, apiKey)
      : undefined;
    const safeMsg = redactSecretText(err.detail.message, apiKey);
    const resolvedStage = err.detail.stage ?? stage;
    const cls = classifySkillMakerError({
      step: err.detail.step || fallbackStep,
      stage: resolvedStage,
      status: err.detail.status,
      text: `${safeMsg}\n${safeResp ?? ''}`,
    });
    return new SkillMakerRequestError({
      ...err.detail,
      stage: resolvedStage,
      category: err.detail.category ?? cls.category,
      retryable: err.detail.retryable ?? cls.retryable,
      userHint: err.detail.userHint ?? cls.userHint,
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
  const cls = classifySkillMakerError({
    step: fallbackStep,
    stage,
    status,
    text: safeText,
  });

  const detail: SkillMakerErrorDetail = {
    step: fallbackStep,
    stage,
    category: cls.category,
    retryable: cls.retryable,
    userHint: cls.userHint,
    url: cleanUrl || undefined,
    status,
    responseText: safeText || undefined,
    message: buildDetailMessage(
      {
        step: fallbackStep,
        stage,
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
  apiKey?: string,
  stage?: SkillMakerStageKey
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
    const cls = classifySkillMakerError({
      step,
      stage,
      status: res.status,
      text: safeText,
    });
    const detail: SkillMakerErrorDetail = {
      step,
      stage,
      category: cls.category,
      retryable: cls.retryable,
      userHint: cls.userHint,
      url: cleanUrl,
      status: res.status,
      responseText: safeText || `(empty ${res.status} ${res.statusText} body)`,
      message: buildDetailMessage(
        {
          step,
          stage,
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
  meta: { step: string; stage?: SkillMakerStageKey; cleanUrl: string; status: number },
  apiKey?: string
): T {
  try {
    return JSON.parse(rawText) as T;
  } catch (parseErr) {
    const safeText = redactSecretText(rawText, apiKey);
    const parseReason =
      parseErr instanceof Error ? parseErr.message : 'Invalid JSON response.';
    const cls = classifySkillMakerError({
      step: meta.step,
      stage: meta.stage,
      status: meta.status,
      text: `${parseReason}\n${safeText}`,
    });
    const detail: SkillMakerErrorDetail = {
      step: meta.step,
      stage: meta.stage,
      category: cls.category,
      retryable: cls.retryable,
      userHint: cls.userHint,
      url: meta.cleanUrl,
      status: meta.status,
      responseText: safeText || parseReason,
      message: buildDetailMessage(
        {
          step: meta.step,
          stage: meta.stage,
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
      stage: 'validate',
      category: 'auth',
      retryable: false,
      userHint: 'Add your Gemini API key via the API Key button.',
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

function isNonRecoverableAuthOrQuotaError(err: unknown): boolean {
  const cls =
    err instanceof SkillMakerRequestError
      ? { category: err.detail.category }
      : classifySkillMakerError({
          status:
            typeof (err as { status?: unknown })?.status === 'number'
              ? ((err as { status: number }).status)
              : undefined,
          text: err instanceof Error ? err.message : String(err ?? ''),
        });
  return (
    cls.category === 'invalid_api_key' ||
    cls.category === 'quota_exceeded' ||
    cls.category === 'invalid_model' ||
    cls.category === 'auth'
  );
}

async function withTransientRetry<T>(
  fn: () => Promise<T>,
  maxAttempts = API_TRANSIENT_MAX_ATTEMPTS
): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      const cls =
        err instanceof SkillMakerRequestError
          ? {
              category: err.detail.category ?? 'unknown',
              retryable: err.detail.retryable ?? false,
            }
          : classifySkillMakerError({
              text: err instanceof Error ? err.message : String(err ?? ''),
            });
      const canAutoRetry =
        attempt < maxAttempts &&
        cls.retryable &&
        (cls.category === 'network' ||
          cls.category === 'rate_limit' ||
          cls.category === 'empty_response');
      if (!canAutoRetry) {
        throw err;
      }
      const delayMs = cls.category === 'rate_limit' ? 3_500 * attempt : 1_500 * attempt;
      await new Promise((r) => window.setTimeout(r, delayMs));
    }
  }
  throw lastErr;
}

function shouldFallbackToGenerateContent(err: unknown): boolean {
  if (!err || isNonRecoverableAuthOrQuotaError(err)) return false;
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

export function validateVideoFileInput(file: File): void {
  if (!file || file.size <= 0) {
    throw new SkillMakerRequestError({
      step: 'upload_validate',
      stage: 'validate',
      category: 'validation_failed',
      retryable: false,
      userHint: 'Pick a valid non-empty video file.',
      message: `Video file "${file?.name ?? 'unknown'}" is empty (0 bytes).`,
    });
  }
  if (file.size > MAX_VIDEO_BYTES) {
    throw new SkillMakerRequestError({
      step: 'upload_validate',
      stage: 'validate',
      category: 'validation_failed',
      retryable: false,
      userHint: 'Choose a video under 2 GB (Gemini Files API limit).',
      message: `Video file "${file.name}" exceeds Gemini Files API 2 GB limit.`,
    });
  }
}

export async function verifyGeminiFileStatus(
  apiKey: string,
  fileName: string
): Promise<
  | { exists: true; file: UploadedGeminiFile }
  | { exists: false; reason: string; expired: boolean }
> {
  const key = apiKey.trim();
  const normalized = fileName.trim();
  if (!key || !normalized) {
    return { exists: false, reason: 'Missing API key or file name.', expired: true };
  }

  const resourcePath = normalized.startsWith('files/') ? normalized : `files/${normalized}`;
  const url = `${GEMINI_API_BASE}/v1beta/${resourcePath}`;

  let res: Response;
  try {
    res = await fetchWithTimeout(
      url,
      {
        method: 'GET',
        headers: { 'x-goog-api-key': key },
        cache: 'no-store',
      },
      25_000
    );
  } catch (err) {
    throw toSkillMakerError(err, 'file_verify', url, key, 'processing');
  }

  if (res.status === 404 || res.status === 410) {
    return {
      exists: false,
      reason: `Gemini file expired or not found (HTTP ${res.status}).`,
      expired: true,
    };
  }

  const checked = await readCheckedResponseText(
    res,
    'file_verify',
    url,
    key,
    'processing'
  );
  const parsed = parseJsonStrict<RawGeminiFilePayload>(
    checked.text,
    { step: 'file_verify', stage: 'processing', cleanUrl: checked.cleanUrl, status: checked.status },
    key
  );
  const payload = parsed.file ?? parsed;
  const state = String(payload.state ?? 'PROCESSING').toUpperCase();
  if (state === 'FAILED') {
    return {
      exists: false,
      reason: payload.error?.message || 'Previously uploaded Gemini file entered FAILED state.',
      expired: true,
    };
  }

  return {
    exists: true,
    file: {
      name: (payload.name ?? resourcePath).trim(),
      uri: (payload.uri ?? '').trim(),
      mimeType: (payload.mimeType ?? 'video/mp4').trim(),
      state,
    },
  };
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
    throw toSkillMakerError(networkErr, 'upload_start', startUrl, apiKey, 'upload');
  }

  const startMeta = await readCheckedResponseText(
    startRes,
    'upload_start',
    startUrl,
    apiKey,
    'upload'
  );

  const sessionUrl = (
    startRes.headers.get('x-goog-upload-url') ??
    startRes.headers.get('X-Goog-Upload-URL') ??
    ''
  ).trim();

  if (!sessionUrl) {
    const responseText =
      redactSecretText(startMeta.text, apiKey) ||
      'Gemini Files API did not expose x-goog-upload-url header.';
    throw new SkillMakerRequestError({
      step: 'upload_start',
      stage: 'upload',
      category: 'upload_interrupted',
      retryable: true,
      url: startMeta.cleanUrl,
      status: startMeta.status,
      responseText,
      message: buildDetailMessage(
        {
          step: 'upload_start',
          stage: 'upload',
          url: startMeta.cleanUrl,
          status: startMeta.status,
          responseText,
        },
        'Resumable upload session URL missing'
      ),
    });
  }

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
          apiKey,
          'upload'
        );
        uploadStatusHeader = (res.headers.get('x-goog-upload-status') ?? '')
          .trim()
          .toLowerCase();
        lastChunkErr = null;
        break;
      } catch (err) {
        const wrapped = toSkillMakerError(err, stepLabel, sessionUrl, apiKey, 'upload');
        lastChunkErr = wrapped;
        const st = wrapped.detail.status;
        const retryable =
          wrapped.detail.retryable !== false &&
          (st === undefined || st >= 500 || st === 429 || st === 408);
        if (!retryable || attempt >= CHUNK_MAX_ATTEMPTS) {
          throw wrapped;
        }
        await new Promise((r) => window.setTimeout(r, attempt * 1_400));
      }
    }

    if (lastChunkErr || !chunkResponse) {
      throw (
        lastChunkErr ??
        new SkillMakerRequestError({
          step: stepLabel,
          stage: 'upload',
          category: 'upload_interrupted',
          retryable: true,
          url: sanitizeUrlWithoutKey(sessionUrl, apiKey),
          message: `Chunk upload failed at ${stepLabel}.`,
        })
      );
    }

    if (uploadStatusHeader === 'cancelled') {
      const responseText =
        redactSecretText(chunkResponse.text, apiKey) ||
        'Upload cancelled by Gemini server (x-goog-upload-status: cancelled).';
      throw new SkillMakerRequestError({
        step: stepLabel,
        stage: 'upload',
        category: 'upload_interrupted',
        retryable: true,
        url: chunkResponse.cleanUrl,
        status: chunkResponse.status,
        responseText,
        message: buildDetailMessage(
          {
            step: stepLabel,
            stage: 'upload',
            url: chunkResponse.cleanUrl,
            status: chunkResponse.status,
            responseText,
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
      stage: 'upload',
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
      stage: 'upload',
      category: 'upload_interrupted',
      retryable: true,
      url: finalCleanUrl,
      status: finalStatus,
      responseText: redactSecretText(finalResponseText, apiKey),
      message: buildDetailMessage(
        {
          step: 'upload_finalize',
          stage: 'upload',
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

export async function uploadVideoBytesOnly(params: {
  apiKey: string;
  file: File;
  mimeType: string;
  onProgress?: (progress: UploadProgressInfo) => void;
}): Promise<{
  file: UploadedGeminiFile;
  uploadMethod: 'ai.files.upload' | 'resumable-fetch-8mb';
}> {
  const apiKey = params.apiKey.trim();
  if (!apiKey) {
    throw new SkillMakerRequestError({
      step: 'auth',
      stage: 'upload',
      category: 'auth',
      retryable: false,
      message: 'Enter and save your Gemini API key before making a skill.',
    });
  }

  validateVideoFileInput(params.file);

  // Large mobile videos (>16 MB) go directly to 8 MB resumable chunks to avoid double upload & RAM spikes
  if (params.file.size > DIRECT_RESUMABLE_THRESHOLD_BYTES) {
    const file = await resumableUploadViaFetch8Mb({
      apiKey,
      file: params.file,
      mimeType: params.mimeType,
      onProgress: params.onProgress,
    });
    return { file, uploadMethod: 'resumable-fetch-8mb' };
  }

  params.onProgress?.({
    method: 'ai.files.upload',
    bytesSent: 0,
    totalBytes: params.file.size,
  });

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

    const uploadedFile: UploadedGeminiFile = {
      name: sdkName,
      uri: (sdkFile.uri ?? '').trim(),
      mimeType: (sdkFile.mimeType ?? params.mimeType).trim() || params.mimeType,
      state: String(sdkFile.state ?? 'PROCESSING').toUpperCase(),
    };

    params.onProgress?.({
      method: 'ai.files.upload',
      pct: 100,
      bytesSent: params.file.size,
      totalBytes: params.file.size,
    });

    return { file: uploadedFile, uploadMethod: 'ai.files.upload' };
  } catch (sdkErr) {
    // Do NOT swallow non-recoverable auth/quota errors into a doomed fallback upload
    if (isNonRecoverableAuthOrQuotaError(sdkErr)) {
      throw toSkillMakerError(
        sdkErr,
        'upload_sdk',
        `${GEMINI_API_BASE}/upload/v1beta/files`,
        apiKey,
        'upload'
      );
    }

    const file = await resumableUploadViaFetch8Mb({
      apiKey,
      file: params.file,
      mimeType: params.mimeType,
      onProgress: params.onProgress,
    });
    return { file, uploadMethod: 'resumable-fetch-8mb' };
  }
}

export async function waitGeminiFileActive(params: {
  apiKey: string;
  fileName: string;
  initialFile: UploadedGeminiFile;
  displayFileName: string;
  onStateChange?: (state: string, uri: string, name: string) => void;
}): Promise<UploadedGeminiFile> {
  const apiKey = params.apiKey.trim();
  let fileName = params.initialFile.name.trim();
  let uri = params.initialFile.uri.trim();
  let resolvedMime = params.initialFile.mimeType.trim() || 'video/mp4';
  let state = params.initialFile.state.trim().toUpperCase();
  const deadline = Date.now() + FILE_POLL_TIMEOUT_MS;

  const resourcePath = fileName.startsWith('files/') ? fileName : `files/${fileName}`;
  const pollUrl = `${GEMINI_API_BASE}/v1beta/${resourcePath}`;

  while (state !== 'ACTIVE') {
    if (state === 'FAILED') {
      throw new SkillMakerRequestError({
        step: 'file_poll',
        stage: 'processing',
        category: 'processing_failed',
        retryable: true,
        url: sanitizeUrlWithoutKey(pollUrl, apiKey),
        message: `Gemini file processing ended with state FAILED for "${params.displayFileName}".`,
      });
    }

    if (Date.now() > deadline) {
      throw new SkillMakerRequestError({
        step: 'file_poll',
        stage: 'processing',
        category: 'processing_failed',
        retryable: true,
        url: sanitizeUrlWithoutKey(pollUrl, apiKey),
        message: `Timed out waiting for uploaded video "${params.displayFileName}" to become ACTIVE (last state: ${state}).`,
      });
    }

    params.onStateChange?.(state, uri, fileName);
    await new Promise((r) => window.setTimeout(r, FILE_POLL_INTERVAL_MS));

    let pollRes: Response;
    try {
      pollRes = await fetchWithTimeout(
        pollUrl,
        {
          method: 'GET',
          headers: { 'x-goog-api-key': apiKey },
          cache: 'no-store',
        },
        30_000
      );
    } catch (networkErr) {
      throw toSkillMakerError(networkErr, 'file_poll', pollUrl, apiKey, 'processing');
    }

    const pollMeta = await readCheckedResponseText(
      pollRes,
      'file_poll',
      pollUrl,
      apiKey,
      'processing'
    );
    const pollData = parseJsonStrict<RawGeminiFilePayload>(
      pollMeta.text,
      {
        step: 'file_poll',
        stage: 'processing',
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
        stage: 'processing',
        category: 'processing_failed',
        retryable: true,
        url: pollMeta.cleanUrl,
        status: pollMeta.status,
        responseText: errBody,
        message: buildDetailMessage(
          {
            step: 'file_poll',
            stage: 'processing',
            url: pollMeta.cleanUrl,
            status: pollMeta.status,
            responseText: errBody,
          },
          `Gemini file processing failed for "${params.displayFileName}"`
        ),
      });
    }
  }

  if (!uri) {
    throw new SkillMakerRequestError({
      step: 'file_poll',
      stage: 'processing',
      category: 'expired_file',
      retryable: true,
      url: sanitizeUrlWithoutKey(pollUrl, apiKey),
      message: 'Uploaded file became ACTIVE but did not return a file URI.',
    });
  }

  params.onStateChange?.('ACTIVE', uri, fileName);
  return { name: fileName, uri, mimeType: resolvedMime, state: 'ACTIVE' };
}

export function validateAnalysisOutput(text: string): { ok: true } | { ok: false; reason: string } {
  const trimmed = (text ?? '').trim();
  if (trimmed.length < MIN_ANALYSIS_CHARS) {
    return {
      ok: false,
      reason: `Analysis response was too short (${trimmed.length} chars; minimum ${MIN_ANALYSIS_CHARS}).`,
    };
  }
  if (/^<!doctype html|^<html/i.test(trimmed)) {
    return {
      ok: false,
      reason: 'Model returned HTML markup instead of a video style analysis.',
    };
  }
  const hasStructure = /#{1,3}\s|\*\*|color|palette|motion|camera|typography/i.test(trimmed);
  if (!hasStructure) {
    return {
      ok: false,
      reason: 'Analysis response lacked structured style sections.',
    };
  }
  return { ok: true };
}

export function validateSkillOutput(text: string): { ok: true } | { ok: false; reason: string } {
  const trimmed = (text ?? '').trim();
  if (trimmed.length < MIN_SKILL_CHARS) {
    return {
      ok: false,
      reason: `Merged skill.md was too short (${trimmed.length} chars; minimum ${MIN_SKILL_CHARS}).`,
    };
  }
  if (trimmed.length > MAX_SKILL_CHARS) {
    return {
      ok: false,
      reason: `Merged skill.md exceeded ${MAX_SKILL_CHARS.toLocaleString()} characters.`,
    };
  }
  if (!/^#\s+\S/m.test(trimmed)) {
    return {
      ok: false,
      reason: 'Merged skill.md is missing a top-level "# Style Name" Markdown heading.',
    };
  }
  if (/^<!doctype html|^<html/i.test(trimmed)) {
    return {
      ok: false,
      reason: 'Merge returned HTML instead of Markdown skill.md.',
    };
  }
  return { ok: true };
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

  const systemInstruction = `You are a principal motion-design analyst reverse-engineering visual style from a reference video into a reusable production spec for a 720x1280 (9:16), silent, deterministic HTML5 Canvas 2D / Three.js renderer.

STRICT RULES:
- Extract VISUAL STYLE & PRODUCTION TECHNIQUES ONLY. Never copy the reference video's literal words, slogans, brand names, logos, watermarks, or copyrighted characters.
- Explicitly label concrete directly-visible details as **[Observed]** and inferred rigging/shader/compositing techniques as **[Inferred]**.
- Supply concrete measurable values: exact #HEX codes, pixel dimensions scaled for 720x1280, percentages, easing formulas / cubic-bezier values, timings in seconds, angles, zoom ratios, opacities, and blur/glow radii.
- Use the timestamp-stamped 0.1s burst frames to measure real motion curves, anticipation, overshoot, settle, cut durations, and transitions.
- Omit audio speculation unless clearly implied by visual beat cuts or lip/caption sync (our target renderer is strictly silent).
- Note anything Canvas 2D / Three.js cannot natively reproduce (real live-action footage, realistic faces/hands, licensed photography) and provide the closest procedural substitute.`;

  const promptText = `Analyze reference video ${params.videoIndex + 1} of ${params.totalVideos} ("${params.fileName}", ${params.durationSec.toFixed(2)}s, ${params.width}x${params.height}).

Provided:
1. Full uploaded video via Gemini Files API.
2. ${params.frames.length} deduplicated burst frames (0.1s apart at key visual changes/cuts, timestamp-stamped).

Produce a dense, structured Markdown style breakdown covering every relevant section below (skip only genuinely inapplicable subsections):
1. **Identity & Aesthetic Mood** (2-3 sentences; no reference text/brands/characters)
2. **Color Palette & Lighting** (exact #HEX codes with roles, gradient angles/stops, shadow/highlight behavior)
3. **Typography & Captions** (font style, weights, sizes for 720x1280, tracking, line-height, alignment, reveal mechanics, Bengali-safe notes)
4. **Scene Composition & Backgrounds** (grid, safe margins in px, negative space %, layer stack back-to-front, environment textures)
5. **Character & Object Design** (if present: silhouette geometry, proportions, stroke widths, rig/limb motion style)
6. **Camera Movement & Framing** (angles, push-in/pull-out/pan/tilt/orbit, zoom ratios, parallax ratios)
7. **Animation & Motion Principles** (cite burst timestamps! timings in sec, easing curves, overshoot %, stagger, idle micro-motion)
8. **Transitions & Editing Rhythm** (cut/wipe/match-cut/flash/dissolve durations and visual mechanics, shot length pacing, beats per 10s)
9. **Visual Effects & Textures** (grain opacity/scale, halftone, vignette, glow/bloom radii, chromatic aberration, color grading)
10. **Visual Sync / Beat Cues** (only observable caption/graphic/beat timing cues)
11. **Do / Don't Rules** (strict aesthetic constraints)
12. **Non-Reproducible Elements & Procedural Substitutes** (real footage/people/photos -> closest Canvas 2D or Three.js substitute)

Tag claims as [Observed] or [Inferred] where appropriate. Be concrete and concise.`;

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
    const caption = `Frame ${label} (t=${t.toFixed(2)}s):`;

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

  return withTransientRetry(async () => {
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
          stage: 'analyze',
          category: 'empty_response',
          retryable: true,
          url: interactionsUrl,
          responseText: `Gemini returned an empty analysis (status: ${status}).`,
          message: `Gemini returned an empty analysis (status: ${status}).`,
        });
      }

      return { text, apiMethod: 'interactions.create' };
    } catch (interactionsErr) {
      if (!shouldFallbackToGenerateContent(interactionsErr)) {
        throw toSkillMakerError(interactionsErr, 'analyze', interactionsUrl, apiKey, 'analyze');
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
            stage: 'analyze',
            category: 'empty_response',
            retryable: true,
            url: generateContentUrl,
            responseText: 'Gemini returned an empty analysis from generateContent.',
            message: 'Gemini returned an empty analysis from generateContent.',
          });
        }

        return { text, apiMethod: 'models.generateContent' };
      } catch (fallbackErr) {
        throw toSkillMakerError(
          fallbackErr,
          'analyze',
          generateContentUrl,
          apiKey,
          'analyze'
        );
      }
    }
  });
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

  const systemInstruction = `You are a principal creative director authoring an actionable, production-grade \`skill.md\` consumed directly by an AI code generator that builds **720x1280 (9:16), silent, deterministic HTML5 Canvas 2D or Three.js (three@0.160.0)** videos.

CRITICAL REQUIREMENTS:
1. Merge the provided video breakdown(s) into ONE cohesive, self-contained \`skill.md\`.
   - With multiple references: **shared traits become STRICT REQUIRED RULES**; **differences become labeled VARIANTS** (Variant A, Variant B).
2. Keep every detail concrete & directly implementable: exact #HEX codes, pixel dimensions for 720x1280, margins, font weights/sizes/tracking, angles, zoom ratios, easing formulas (cubic-bezier / math), exact durations in seconds, staggers, transition mechanics, grain/glow/shadow opacities and radii.
3. Explicitly distinguish **[Observed]** facts from **[Inferred]** production techniques.
4. Target renderer constraints: recommend Canvas 2D vs Three.js, strictly silent (no audio/WebAudio/ffmpeg/Python/Node/external images), deterministic \`render(t)\` only (no Math.random/Date), safe margins, and \`Noto Sans Bengali\` support.
5. **Copy STYLE only** — never include reference text, slogans, brand names, logos, watermarks, or copyrighted characters.
6. Include only sections supported by the reference video(s). Skip filler.
7. Keep total Markdown strictly **under ${MAX_SKILL_CHARS.toLocaleString()} characters** (target crisp, dense 9,000–24,000 chars).
8. Start immediately with \`# <Style Name>\` (no outer code fence).`;

  const mergedSource = params.analyses
    .map(
      (a, i) =>
        `## Reference Video ${i + 1}: ${String(a.fileName ?? 'video').slice(0, 120)} (${(Number(a.durationSec) || 0).toFixed(2)}s)\n\n${String(a.analysis ?? '')}`
    )
    .join('\n\n---\n\n');

  const prompt = `${
    desiredName
      ? `Suggested skill name: "${desiredName}"\n\n`
      : 'Invent a short, original style name (2-5 words, no brand names).\n\n'
  }Merge the following ${params.analyses.length} reference analysis report(s) into ONE actionable \`skill.md\`. Include every relevant section supported by the references:

# <Style Name>
1. **Skill Identity & Purpose** (renderer recommendation: Canvas 2D or Three.js, 720x1280, silent, deterministic; strict shared rules vs optional variants)
2. **Visual Style Definition** (overall aesthetic grammar, [Observed] vs [Inferred])
3. **Required Production Assets** (procedural textures, precomputed offscreen canvases, geometric rigs, Google Fonts)
4. **Scene Composition Rules** (grid, safe margins in px, negative space %, layer hierarchy)
5. **Character & Object Design Rules** (if supported by reference)
6. **Animation & Motion Principles** (timings, easing formulas, overshoot, stagger, idle motion)
7. **Camera Movement Instructions** (angles, framing, push/pull/pan/orbit, zoom ratios, parallax)
8. **Transition Techniques** (mechanics & exact durations in seconds)
9. **Typography & Caption Rules** (720x1280 sizing, hierarchy, reveals, Bengali-safe handling)
10. **Color & Lighting Rules** (exact #HEX codes, gradients, shadows, highlights)
11. **Visual Effects** (grain, halftone, vignette, glow/bloom, grading)
12. **Timing & Editing Principles** (shot lengths, pacing, beats per 10s, hook/build/payoff)
13. **Synchronization Rules** (visual beat/caption sync notes when observable; silent output only)
14. **Step-by-Step Production Workflow** (exact implementation order for a generator building a new video)
15. **Quality-Control Checklist** (concrete verifiable checks before finalizing)
16. **Reproducing the Reference Style & Non-Reproducible Substitutes** (Do/Don't rules + closest Canvas 2D/Three.js substitutes for live-action/people/photos)

Source analyses:

${mergedSource}`;

  const interactionsUrl = `${GEMINI_API_BASE}/v1beta/interactions`;
  const generateContentUrl = `${GEMINI_API_BASE}/v1beta/models/${encodeURIComponent(modelId)}:generateContent`;

  return withTransientRetry(async () => {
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
          stage: 'merge',
          category: 'empty_response',
          retryable: true,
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
        throw toSkillMakerError(interactionsErr, 'merge', interactionsUrl, apiKey, 'merge');
      }

      try {
        const response = await ai.models.generateContent({
          model: modelId,
          contents: prompt,
          config: { systemInstruction },
        });

        const rawText = response.text?.trim() ?? '';
        if (!rawText) {
          throw new SkillMakerRequestError({
            step: 'merge',
            stage: 'merge',
            category: 'empty_response',
            retryable: true,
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
        throw toSkillMakerError(fallbackErr, 'merge', generateContentUrl, apiKey, 'merge');
      }
    }
  });
}
