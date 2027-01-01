'use client';

import { SKILL_MAKER_DB_NAME } from './constants';
import type { ExtractedVideoFrame } from './video-frames';
import type {
  GeminiApiMethod,
  SkillMakerErrorDetail,
  SkillMakerStageKey,
  SkillMakerStageStatus,
} from './types';

const DB_VERSION = 1;
const STORE_JOBS = 'jobs';
const STORE_VIDEO_BLOBS = 'video_blobs';
const STORE_FRAME_SETS = 'frame_sets';
export const JOB_LOCK_TTL_MS = 45_000;

export interface SkillMakerVideoStageMap {
  validate: SkillMakerStageStatus;
  upload: SkillMakerStageStatus;
  processing: SkillMakerStageStatus;
  frames: SkillMakerStageStatus;
  analyze: SkillMakerStageStatus;
  analysis_validate: SkillMakerStageStatus;
}

export interface SkillMakerCheckpointVideo {
  id: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  lastModified: number;
  hasStoredBlob: boolean;
  durationSec?: number;
  width?: number;
  height?: number;
  stages: SkillMakerVideoStageMap;
  uploadMethod?: 'ai.files.upload' | 'resumable-fetch-8mb';
  uploadProgressPct?: number;
  uploadBytesSent?: number;
  uploadedFileUri?: string;
  uploadedFileName?: string;
  uploadedAtMs?: number;
  fileState?: string;
  hasStoredFrames: boolean;
  frameCount: number;
  skippedDuplicateCount?: number;
  burstCount: number;
  burstTimestamps: number[];
  analysisApiMethod?: GeminiApiMethod;
  analysisOutput?: string;
  analysisCompletedAtMs?: number;
  error?: string;
  errorDetail?: SkillMakerErrorDetail;
}

export interface SkillMakerJobLock {
  holderId: string;
  acquiredAtMs: number;
  expiresAtMs: number;
}

export interface SkillMakerJob {
  id: string;
  schemaVersion: 1;
  createdAt: string;
  updatedAt: string;
  updatedAtMs: number;
  status: 'running' | 'failed' | 'complete' | 'interrupted';
  modelId: string;
  desiredName: string;
  currentStage: SkillMakerStageKey;
  currentVideoIndex?: number;
  lastCheckpoint: string;
  videos: SkillMakerCheckpointVideo[];
  mergeStatus: SkillMakerStageStatus;
  mergeApiMethod?: GeminiApiMethod;
  skillValidateStatus: SkillMakerStageStatus;
  saveStatus: SkillMakerStageStatus;
  finalSkillId?: string;
  finalSkillName?: string;
  finalSkillContent?: string;
  finalCharCount?: number;
  error?: string;
  errorDetail?: SkillMakerErrorDetail;
  lock?: SkillMakerJobLock;
}

export interface StoredFrameSet {
  key: string;
  jobId: string;
  videoId: string;
  durationSec: number;
  width: number;
  height: number;
  burstCount: number;
  burstTimestamps: number[];
  skippedDuplicateCount: number;
  frames: ExtractedVideoFrame[];
  savedAtMs: number;
}

export interface StoredVideoBlob {
  key: string;
  jobId: string;
  videoId: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  lastModified: number;
  blob: Blob;
  savedAtMs: number;
}

export interface ResumePointInfo {
  stage: SkillMakerStageKey;
  videoIndex?: number;
  label: string;
  completedVideosCount: number;
  totalVideos: number;
}

function makeMediaKey(jobId: string, videoId: string): string {
  return `${jobId}::${videoId}`;
}

export function isIndexedDbAvailable(): boolean {
  return typeof window !== 'undefined' && typeof window.indexedDB !== 'undefined';
}

function isQuotaError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { name?: string; code?: number; message?: string };
  return (
    e.name === 'QuotaExceededError' ||
    e.name === 'NS_ERROR_DOM_QUOTA_REACHED' ||
    e.code === 22 ||
    e.code === 1014 ||
    /quota|storage.*full|exceeded/i.test(e.message ?? '')
  );
}

let dbPromise: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
  if (!isIndexedDbAvailable()) {
    return Promise.reject(new Error('IndexedDB is not available in this browser context.'));
  }
  if (dbPromise) return dbPromise;

  dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
    const request = window.indexedDB.open(SKILL_MAKER_DB_NAME, DB_VERSION);

    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_JOBS)) {
        const jobsStore = db.createObjectStore(STORE_JOBS, { keyPath: 'id' });
        jobsStore.createIndex('updatedAtMs', 'updatedAtMs', { unique: false });
      }
      if (!db.objectStoreNames.contains(STORE_VIDEO_BLOBS)) {
        const blobStore = db.createObjectStore(STORE_VIDEO_BLOBS, { keyPath: 'key' });
        blobStore.createIndex('jobId', 'jobId', { unique: false });
      }
      if (!db.objectStoreNames.contains(STORE_FRAME_SETS)) {
        const frameStore = db.createObjectStore(STORE_FRAME_SETS, { keyPath: 'key' });
        frameStore.createIndex('jobId', 'jobId', { unique: false });
      }
    };

    request.onsuccess = () => {
      const db = request.result;
      db.onclose = () => {
        dbPromise = null;
      };
      db.onversionchange = () => {
        db.close();
        dbPromise = null;
      };
      resolve(db);
    };

    request.onerror = () => {
      dbPromise = null;
      reject(request.error ?? new Error('Failed opening Skill Maker IndexedDB.'));
    };

    request.onblocked = () => {
      dbPromise = null;
      reject(new Error('Skill Maker database upgrade was blocked by another tab.'));
    };
  });

  return dbPromise;
}

function reqToPromise<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('IndexedDB request failed.'));
  });
}

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted.'));
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed.'));
  });
}

export function isValidSkillMakerJob(raw: unknown): raw is SkillMakerJob {
  if (!raw || typeof raw !== 'object') return false;
  const j = raw as Partial<SkillMakerJob>;
  if (typeof j.id !== 'string' || !j.id) return false;
  if (j.schemaVersion !== 1) return false;
  if (!Array.isArray(j.videos) || j.videos.length === 0) return false;
  if (typeof j.modelId !== 'string') return false;
  if (typeof j.status !== 'string') return false;
  return j.videos.every(
    (v) =>
      v &&
      typeof v === 'object' &&
      typeof v.id === 'string' &&
      typeof v.fileName === 'string' &&
      v.stages &&
      typeof v.stages === 'object'
  );
}

export function isValidFrameSet(raw: unknown): raw is StoredFrameSet {
  if (!raw || typeof raw !== 'object') return false;
  const fs = raw as Partial<StoredFrameSet>;
  if (typeof fs.durationSec !== 'number' || !Number.isFinite(fs.durationSec) || fs.durationSec <= 0) {
    return false;
  }
  if (!Array.isArray(fs.frames) || fs.frames.length === 0) return false;
  return fs.frames.every(
    (f) =>
      f &&
      typeof f === 'object' &&
      typeof f.base64 === 'string' &&
      f.base64.length > 100 &&
      typeof f.label === 'string'
  );
}

export function createInitialVideoStages(): SkillMakerVideoStageMap {
  return {
    validate: 'pending',
    upload: 'pending',
    processing: 'pending',
    frames: 'pending',
    analyze: 'pending',
    analysis_validate: 'pending',
  };
}

export function createSkillMakerJob(params: {
  id: string;
  modelId: string;
  desiredName: string;
  files: Array<{ id: string; file: File; mimeType: string }>;
}): SkillMakerJob {
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  return {
    id: params.id,
    schemaVersion: 1,
    createdAt: nowIso,
    updatedAt: nowIso,
    updatedAtMs: nowMs,
    status: 'running',
    modelId: params.modelId,
    desiredName: params.desiredName,
    currentStage: 'validate',
    currentVideoIndex: 0,
    lastCheckpoint: 'Job initialized',
    videos: params.files.map((item) => ({
      id: item.id,
      fileName: item.file.name,
      mimeType: item.mimeType,
      sizeBytes: item.file.size,
      lastModified: item.file.lastModified,
      hasStoredBlob: false,
      stages: createInitialVideoStages(),
      hasStoredFrames: false,
      frameCount: 0,
      burstCount: 0,
      burstTimestamps: [],
    })),
    mergeStatus: 'pending',
    skillValidateStatus: 'pending',
    saveStatus: 'pending',
    finalSkillId: `sk-${nowMs.toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
  };
}

export async function saveJobCheckpoint(job: SkillMakerJob): Promise<boolean> {
  if (!isIndexedDbAvailable()) return false;
  try {
    const db = await openDb();
    const tx = db.transaction(STORE_JOBS, 'readwrite');
    const nowMs = Date.now();
    const record: SkillMakerJob = {
      ...job,
      updatedAtMs: nowMs,
      updatedAt: new Date(nowMs).toISOString(),
    };
    tx.objectStore(STORE_JOBS).put(record);
    await txDone(tx);
    return true;
  } catch {
    return false;
  }
}

export async function loadJobById(jobId: string): Promise<SkillMakerJob | null> {
  if (!isIndexedDbAvailable() || !jobId) return null;
  try {
    const db = await openDb();
    const tx = db.transaction(STORE_JOBS, 'readonly');
    const raw = await reqToPromise(tx.objectStore(STORE_JOBS).get(jobId));
    return isValidSkillMakerJob(raw) ? raw : null;
  } catch {
    return null;
  }
}

export async function loadLatestResumableJob(): Promise<SkillMakerJob | null> {
  if (!isIndexedDbAvailable()) return null;
  try {
    const db = await openDb();
    const tx = db.transaction(STORE_JOBS, 'readonly');
    const allRaw = await reqToPromise(tx.objectStore(STORE_JOBS).getAll());
    if (!Array.isArray(allRaw) || allRaw.length === 0) return null;

    const candidates = allRaw
      .filter(isValidSkillMakerJob)
      .filter((j) => j.status !== 'complete')
      .sort((a, b) => (b.updatedAtMs || 0) - (a.updatedAtMs || 0));

    if (candidates.length === 0) return null;

    const latest = candidates[0];
    // Mark interrupted jobs cleanly when recovered after refresh/closure
    if (latest.status === 'running') {
      const lockExpired = !latest.lock || latest.lock.expiresAtMs <= Date.now();
      if (lockExpired) {
        return {
          ...latest,
          status: 'interrupted',
          lock: undefined,
        };
      }
    }
    return latest;
  } catch {
    return null;
  }
}

export async function saveVideoBlobCheckpoint(
  jobId: string,
  videoId: string,
  file: File,
  mimeType: string
): Promise<{ ok: boolean; quotaExceeded?: boolean; error?: string }> {
  if (!isIndexedDbAvailable()) {
    return { ok: false, error: 'IndexedDB unavailable.' };
  }
  try {
    const db = await openDb();
    const tx = db.transaction(STORE_VIDEO_BLOBS, 'readwrite');
    const record: StoredVideoBlob = {
      key: makeMediaKey(jobId, videoId),
      jobId,
      videoId,
      fileName: file.name,
      mimeType,
      sizeBytes: file.size,
      lastModified: file.lastModified,
      blob: file,
      savedAtMs: Date.now(),
    };
    tx.objectStore(STORE_VIDEO_BLOBS).put(record);
    await txDone(tx);
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      quotaExceeded: isQuotaError(err),
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function loadVideoFileFromCheckpoint(
  jobId: string,
  videoId: string
): Promise<File | null> {
  if (!isIndexedDbAvailable()) return null;
  try {
    const db = await openDb();
    const tx = db.transaction(STORE_VIDEO_BLOBS, 'readonly');
    const raw = (await reqToPromise(
      tx.objectStore(STORE_VIDEO_BLOBS).get(makeMediaKey(jobId, videoId))
    )) as StoredVideoBlob | undefined;

    if (!raw || !(raw.blob instanceof Blob) || raw.blob.size <= 0) {
      return null;
    }
    if (raw.blob instanceof File) {
      return raw.blob;
    }
    return new File([raw.blob], raw.fileName || 'video.mp4', {
      type: raw.mimeType || raw.blob.type || 'video/mp4',
      lastModified: raw.lastModified || Date.now(),
    });
  } catch {
    return null;
  }
}

export async function saveFrameSetCheckpoint(
  jobId: string,
  videoId: string,
  data: {
    durationSec: number;
    width: number;
    height: number;
    burstCount: number;
    burstTimestamps: number[];
    skippedDuplicateCount: number;
    frames: ExtractedVideoFrame[];
  }
): Promise<boolean> {
  if (!isIndexedDbAvailable()) return false;
  try {
    const db = await openDb();
    const tx = db.transaction(STORE_FRAME_SETS, 'readwrite');
    const record: StoredFrameSet = {
      key: makeMediaKey(jobId, videoId),
      jobId,
      videoId,
      durationSec: data.durationSec,
      width: data.width,
      height: data.height,
      burstCount: data.burstCount,
      burstTimestamps: data.burstTimestamps,
      skippedDuplicateCount: data.skippedDuplicateCount,
      frames: data.frames,
      savedAtMs: Date.now(),
    };
    tx.objectStore(STORE_FRAME_SETS).put(record);
    await txDone(tx);
    return true;
  } catch {
    return false;
  }
}

export async function loadFrameSetFromCheckpoint(
  jobId: string,
  videoId: string
): Promise<StoredFrameSet | null> {
  if (!isIndexedDbAvailable()) return null;
  try {
    const db = await openDb();
    const tx = db.transaction(STORE_FRAME_SETS, 'readonly');
    const raw = await reqToPromise(
      tx.objectStore(STORE_FRAME_SETS).get(makeMediaKey(jobId, videoId))
    );
    return isValidFrameSet(raw) ? raw : null;
  } catch {
    return null;
  }
}

export async function acquireJobLock(
  jobId: string,
  holderId: string,
  ttlMs = JOB_LOCK_TTL_MS
): Promise<{ ok: true } | { ok: false; reason: string }> {
  if (!isIndexedDbAvailable()) return { ok: true };
  try {
    const db = await openDb();
    const tx = db.transaction(STORE_JOBS, 'readwrite');
    const store = tx.objectStore(STORE_JOBS);
    const raw = await reqToPromise(store.get(jobId));
    if (!isValidSkillMakerJob(raw)) {
      return { ok: true };
    }
    const nowMs = Date.now();
    if (
      raw.lock &&
      raw.lock.holderId !== holderId &&
      raw.lock.expiresAtMs > nowMs
    ) {
      return {
        ok: false,
        reason: 'This Skill Maker job is already being processed in another tab or request.',
      };
    }
    raw.lock = {
      holderId,
      acquiredAtMs: nowMs,
      expiresAtMs: nowMs + ttlMs,
    };
    raw.updatedAtMs = nowMs;
    raw.updatedAt = new Date(nowMs).toISOString();
    store.put(raw);
    await txDone(tx);
    return { ok: true };
  } catch {
    return { ok: true };
  }
}

export async function renewJobLock(
  jobId: string,
  holderId: string,
  ttlMs = JOB_LOCK_TTL_MS
): Promise<void> {
  if (!isIndexedDbAvailable()) return;
  try {
    const db = await openDb();
    const tx = db.transaction(STORE_JOBS, 'readwrite');
    const store = tx.objectStore(STORE_JOBS);
    const raw = await reqToPromise(store.get(jobId));
    if (!isValidSkillMakerJob(raw)) return;
    if (raw.lock && raw.lock.holderId !== holderId) return;
    const nowMs = Date.now();
    raw.lock = {
      holderId,
      acquiredAtMs: raw.lock?.acquiredAtMs ?? nowMs,
      expiresAtMs: nowMs + ttlMs,
    };
    store.put(raw);
    await txDone(tx);
  } catch {
    // ignore background lease errors
  }
}

export async function releaseJobLock(jobId: string, holderId: string): Promise<void> {
  if (!isIndexedDbAvailable()) return;
  try {
    const db = await openDb();
    const tx = db.transaction(STORE_JOBS, 'readwrite');
    const store = tx.objectStore(STORE_JOBS);
    const raw = await reqToPromise(store.get(jobId));
    if (!isValidSkillMakerJob(raw)) return;
    if (raw.lock && raw.lock.holderId === holderId) {
      delete raw.lock;
      store.put(raw);
    }
    await txDone(tx);
  } catch {
    // ignore
  }
}

async function deleteByJobIndex(
  db: IDBDatabase,
  storeName: string,
  jobId: string
): Promise<void> {
  const tx = db.transaction(storeName, 'readwrite');
  const store = tx.objectStore(storeName);
  const idx = store.index('jobId');
  const keys = await reqToPromise(idx.getAllKeys(jobId));
  for (const key of keys) {
    store.delete(key);
  }
  await txDone(tx);
}

export async function cleanupJobMediaAndDelete(jobId: string): Promise<void> {
  if (!isIndexedDbAvailable() || !jobId) return;
  try {
    const db = await openDb();
    await deleteByJobIndex(db, STORE_VIDEO_BLOBS, jobId);
    await deleteByJobIndex(db, STORE_FRAME_SETS, jobId);
    const tx = db.transaction(STORE_JOBS, 'readwrite');
    tx.objectStore(STORE_JOBS).delete(jobId);
    await txDone(tx);
  } catch {
    // ignore cleanup failures
  }
}

export async function cleanupVideoMediaAfterAnalysis(
  jobId: string,
  videoId: string
): Promise<void> {
  if (!isIndexedDbAvailable() || !jobId || !videoId) return;
  try {
    const key = makeMediaKey(jobId, videoId);
    const db = await openDb();
    const tx = db.transaction([STORE_VIDEO_BLOBS, STORE_FRAME_SETS], 'readwrite');
    tx.objectStore(STORE_VIDEO_BLOBS).delete(key);
    tx.objectStore(STORE_FRAME_SETS).delete(key);
    await txDone(tx);
  } catch {
    // ignore
  }
}

export function describeResumePoint(job: SkillMakerJob): ResumePointInfo {
  const totalVideos = job.videos.length;
  const completedVideosCount = job.videos.filter(
    (v) => v.stages.analysis_validate === 'done' && Boolean(v.analysisOutput)
  ).length;

  for (let i = 0; i < totalVideos; i += 1) {
    const v = job.videos[i];
    const vNum = i + 1;

    if (v.stages.analysis_validate === 'done' && v.analysisOutput) {
      continue;
    }
    if (v.stages.validate !== 'done') {
      return {
        stage: 'validate',
        videoIndex: i,
        label: `Video ${vNum} — Validation`,
        completedVideosCount,
        totalVideos,
      };
    }
    if (v.stages.upload !== 'done') {
      return {
        stage: 'upload',
        videoIndex: i,
        label: `Video ${vNum} — Video Upload`,
        completedVideosCount,
        totalVideos,
      };
    }
    if (v.stages.processing !== 'done') {
      return {
        stage: 'processing',
        videoIndex: i,
        label: `Video ${vNum} — Gemini File Processing`,
        completedVideosCount,
        totalVideos,
      };
    }
    if (v.stages.frames !== 'done') {
      return {
        stage: 'frames',
        videoIndex: i,
        label: `Video ${vNum} — Frame Extraction`,
        completedVideosCount,
        totalVideos,
      };
    }
    if (v.stages.analyze !== 'done') {
      return {
        stage: 'analyze',
        videoIndex: i,
        label: `Video ${vNum} — Video Analysis`,
        completedVideosCount,
        totalVideos,
      };
    }
    return {
      stage: 'analysis_validate',
      videoIndex: i,
      label: `Video ${vNum} — Analysis Validation`,
      completedVideosCount,
      totalVideos,
    };
  }

  if (job.mergeStatus !== 'done' || !job.finalSkillContent) {
    return {
      stage: 'merge',
      label: 'Skill Merging',
      completedVideosCount,
      totalVideos,
    };
  }

  if (job.skillValidateStatus !== 'done') {
    return {
      stage: 'skill_validate',
      label: 'Final Skill Validation',
      completedVideosCount,
      totalVideos,
    };
  }

  return {
    stage: 'save',
    label: 'Save Skill',
    completedVideosCount,
    totalVideos,
  };
}
