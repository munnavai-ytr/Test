'use client';

import type { GeminiApiMethod } from './types';
import type { ExtractedVideoFrame } from './video-frames';

const FILE_POLL_INTERVAL_MS = 2_500;
const FILE_POLL_TIMEOUT_MS = 180_000;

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

export interface UploadedGeminiFile {
  name: string;
  uri: string;
  mimeType: string;
  state: string;
}

export async function uploadVideoAndWaitActive(params: {
  file: File;
  mimeType: string;
  onStatus?: (
    state: 'uploading' | 'processing' | 'active',
    fileState?: string,
    uri?: string,
    name?: string
  ) => void;
}): Promise<UploadedGeminiFile> {
  params.onStatus?.('uploading');

  const formData = new FormData();
  formData.append('file', params.file);
  formData.append('mimeType', params.mimeType);
  formData.append('displayName', params.file.name);

  const uploadRes = await fetch('/api/skill-maker/upload', {
    method: 'POST',
    body: formData,
  });
  const uploadData = (await uploadRes.json()) as Partial<UploadedGeminiFile> & {
    error?: string;
  };
  if (!uploadRes.ok || !uploadData.name) {
    throw new Error(
      uploadData.error || `Video upload failed (${uploadRes.status}).`
    );
  }

  let fileName = uploadData.name.trim();
  let uri = (uploadData.uri ?? '').trim();
  let resolvedMime = (uploadData.mimeType ?? params.mimeType).trim() || params.mimeType;
  let state = String(uploadData.state ?? 'PROCESSING').toUpperCase();
  const deadline = Date.now() + FILE_POLL_TIMEOUT_MS;

  while (state !== 'ACTIVE') {
    if (state === 'FAILED') {
      throw new Error(
        `Gemini file processing ended with state FAILED for "${params.file.name}".`
      );
    }
    if (Date.now() > deadline) {
      throw new Error(
        `Timed out waiting for uploaded video "${params.file.name}" to become ACTIVE (last state: ${state}).`
      );
    }

    params.onStatus?.('processing', state, uri, fileName);
    await new Promise((r) => window.setTimeout(r, FILE_POLL_INTERVAL_MS));

    const statusRes = await fetch(
      `/api/skill-maker/file-status?name=${encodeURIComponent(fileName)}`,
      { cache: 'no-store' }
    );
    const statusData = (await statusRes.json()) as Partial<UploadedGeminiFile> & {
      error?: string;
      errorMessage?: string;
    };
    if (!statusRes.ok) {
      throw new Error(
        statusData.error || `Failed checking video status (${statusRes.status}).`
      );
    }
    if (statusData.state === 'FAILED') {
      throw new Error(
        statusData.errorMessage
          ? `Gemini file processing failed: ${statusData.errorMessage}`
          : `Gemini file processing ended with state FAILED for "${params.file.name}".`
      );
    }
    fileName = (statusData.name ?? fileName).trim();
    uri = (statusData.uri ?? uri).trim();
    resolvedMime = (statusData.mimeType ?? resolvedMime).trim() || resolvedMime;
    state = String(statusData.state ?? 'PROCESSING').toUpperCase();
  }

  if (!uri) {
    throw new Error('Uploaded file became ACTIVE but did not return a file URI.');
  }

  params.onStatus?.('active', state, uri, fileName);
  return { name: fileName, uri, mimeType: resolvedMime, state };
}

export async function analyzeReferenceVideoClient(params: {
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
  const res = await fetch('/api/skill-maker/analyze', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  });
  const data = (await res.json()) as {
    text?: string;
    apiMethod?: GeminiApiMethod;
    error?: string;
  };
  if (!res.ok || !data.text) {
    throw new Error(data.error || `Video analysis failed (${res.status}).`);
  }
  return {
    text: data.text,
    apiMethod: data.apiMethod ?? 'interactions.create',
  };
}

export async function mergeAnalysesIntoSkillMdClient(params: {
  modelId: string;
  desiredName?: string;
  analyses: Array<{ fileName: string; durationSec: number; analysis: string }>;
}): Promise<{ skillName: string; content: string; apiMethod: GeminiApiMethod }> {
  const res = await fetch('/api/skill-maker/merge', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  });
  const data = (await res.json()) as {
    skillName?: string;
    content?: string;
    apiMethod?: GeminiApiMethod;
    error?: string;
  };
  if (!res.ok || !data.content) {
    throw new Error(data.error || `Skill merge failed (${res.status}).`);
  }
  return {
    skillName: data.skillName || params.desiredName?.trim() || 'Custom Skill',
    content: data.content,
    apiMethod: data.apiMethod ?? 'interactions.create',
  };
}
