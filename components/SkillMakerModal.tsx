'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import {
  AlertTriangle,
  CheckCircle2,
  Cpu,
  Download,
  Film,
  KeyRound,
  Loader2,
  Play,
  Plus,
  RotateCcw,
  Trash2,
  Upload,
  Wand2,
  X,
  XCircle,
} from 'lucide-react';
import { MAX_SKILL_CHARS } from '@/lib/constants';
import { formatBytes } from '@/lib/format';
import { getMaskedApiKeyDisplay } from '@/lib/gemini-client';
import {
  SkillMakerRequestError,
  analyzeReferenceVideoClient,
  mergeAnalysesIntoSkillMdClient,
  redactSecretText,
  resolveVideoMimeType,
  toSkillMakerError,
  uploadVideoBytesOnly,
  validateAnalysisOutput,
  validateSkillOutput,
  validateVideoFileInput,
  verifyGeminiFileStatus,
  waitGeminiFileActive,
  type UploadedGeminiFile,
} from '@/lib/skill-maker-client';
import {
  acquireJobLock,
  cleanupJobMediaAndDelete,
  cleanupVideoMediaAfterAnalysis,
  createSkillMakerJob,
  describeResumePoint,
  loadFrameSetFromCheckpoint,
  loadLatestResumableJob,
  loadVideoFileFromCheckpoint,
  releaseJobLock,
  renewJobLock,
  saveFrameSetCheckpoint,
  saveJobCheckpoint,
  saveVideoBlobCheckpoint,
  type SkillMakerCheckpointVideo,
  type SkillMakerJob,
} from '@/lib/skill-maker-db';
import { downloadSkillMarkdown } from '@/lib/skills-storage';
import {
  extractBurstFramesFromVideo,
  type VideoFrameExtractionResult,
} from '@/lib/video-frames';
import type {
  GeminiModelEntry,
  SavedSkill,
  SkillMakerErrorDetail,
  SkillMakerStageKey,
  SkillMakerTelemetry,
  SkillMakerVideoLog,
} from '@/lib/types';

interface SkillMakerModalProps {
  open: boolean;
  onClose: () => void;
  apiKey: string;
  onOpenApiKeySheet: () => void;
  selectedModel: GeminiModelEntry | null;
  savedSkills: SavedSkill[];
  onSaveSkill: (skill: SavedSkill) => { ok: boolean; error?: string };
  onDeleteSkill: (id: string) => void;
  onUseSkill: (skill: SavedSkill) => void;
  onOpenModelPicker: () => void;
  onTelemetryUpdate: (telemetry: SkillMakerTelemetry) => void;
  onOpenDevPanel: () => void;
}

interface PickedFileItem {
  id: string;
  file: File;
}

function getNowMs(): number {
  return Date.now();
}

function makeClientId(prefix: string, suffix?: string): string {
  const rand = Math.random().toString(36).slice(2, 7);
  const stamp = Date.now().toString(36);
  return suffix ? `${prefix}-${stamp}-${suffix}-${rand}` : `${prefix}-${stamp}-${rand}`;
}

function getStageHumanLabel(stage: SkillMakerStageKey): string {
  switch (stage) {
    case 'validate':
      return 'Validation';
    case 'upload':
      return 'Video Upload';
    case 'processing':
      return 'Gemini File Processing';
    case 'frames':
      return 'Frame Extraction';
    case 'analyze':
      return 'Video Analysis';
    case 'analysis_validate':
      return 'Analysis Validation';
    case 'merge':
      return 'Skill Merging';
    case 'skill_validate':
      return 'Final Skill Validation';
    case 'save':
      return 'Save Skill';
  }
}

function jobVideoToLog(
  v: SkillMakerCheckpointVideo,
  reused?: { upload?: boolean; frames?: boolean; analysis?: boolean }
): SkillMakerVideoLog {
  let uploadStatus: SkillMakerVideoLog['uploadStatus'] = 'pending';
  if (v.stages.processing === 'done') uploadStatus = 'active';
  else if (v.stages.processing === 'running') uploadStatus = 'processing';
  else if (v.stages.upload === 'done') uploadStatus = 'processing';
  else if (v.stages.upload === 'running') uploadStatus = 'uploading';
  else if (v.stages.upload === 'failed' || v.stages.processing === 'failed') {
    uploadStatus = 'failed';
  }

  let frameExtractStatus: SkillMakerVideoLog['frameExtractStatus'] = 'pending';
  if (v.stages.frames === 'done') frameExtractStatus = 'done';
  else if (v.stages.frames === 'running') frameExtractStatus = 'extracting';
  else if (v.stages.frames === 'failed') frameExtractStatus = 'failed';

  let analysisStatus: SkillMakerVideoLog['analysisStatus'] = 'pending';
  if (v.stages.analysis_validate === 'done') analysisStatus = 'done';
  else if (v.stages.analyze === 'running' || v.stages.analysis_validate === 'running') {
    analysisStatus = 'running';
  } else if (v.stages.analyze === 'failed' || v.stages.analysis_validate === 'failed') {
    analysisStatus = 'failed';
  }

  let currentStage: SkillMakerStageKey | undefined;
  const order: SkillMakerStageKey[] = [
    'validate',
    'upload',
    'processing',
    'frames',
    'analyze',
    'analysis_validate',
  ];
  for (const s of order) {
    if (v.stages[s as keyof typeof v.stages] === 'running') {
      currentStage = s;
      break;
    }
  }
  if (!currentStage) {
    for (const s of order) {
      if (v.stages[s as keyof typeof v.stages] === 'failed') {
        currentStage = s;
        break;
      }
    }
  }

  return {
    id: v.id,
    fileName: v.fileName,
    mimeType: v.mimeType,
    sizeBytes: v.sizeBytes,
    durationSec: v.durationSec,
    currentStage,
    uploadStatus,
    uploadMethod: v.uploadMethod,
    uploadProgressPct: v.uploadProgressPct,
    uploadBytesSent: v.uploadBytesSent,
    uploadedFileUri: v.uploadedFileUri,
    uploadedFileName: v.uploadedFileName,
    fileState: v.fileState,
    frameExtractStatus,
    frameCount: v.frameCount,
    burstCount: v.burstCount,
    burstTimestamps: v.burstTimestamps,
    analysisStatus,
    analysisValidated: v.stages.analysis_validate === 'done',
    reusedUpload: reused?.upload,
    reusedFrames: reused?.frames,
    reusedAnalysis: reused?.analysis,
    apiMethod: v.analysisApiMethod,
    analysisOutput: v.analysisOutput,
    error: v.error,
    errorDetail: v.errorDetail,
  };
}

function buildTelemetryFromJob(
  job: SkillMakerJob,
  extras?: {
    resumedFromStage?: string;
    reusedStages?: string[];
    errors?: string[];
    errorDetails?: SkillMakerErrorDetail[];
    durationMs?: number;
    savedToStorage?: boolean;
    storageError?: string;
  }
): SkillMakerTelemetry {
  const mapMerge = (): SkillMakerTelemetry['mergeStatus'] => {
    if (job.mergeStatus === 'done') return 'done';
    if (job.mergeStatus === 'running') return 'running';
    if (job.mergeStatus === 'failed') return 'failed';
    if (job.mergeStatus === 'skipped') return 'skipped';
    return 'pending';
  };

  return {
    id: job.id,
    jobId: job.id,
    startedAt: job.createdAt,
    status:
      job.status === 'complete'
        ? 'complete'
        : job.status === 'failed' || job.status === 'interrupted'
          ? 'failed'
          : 'running',
    modelId: job.modelId,
    resumedFromStage: extras?.resumedFromStage,
    reusedStages: extras?.reusedStages,
    videos: job.videos.map((v) => jobVideoToLog(v)),
    mergeStatus: mapMerge(),
    mergeValidated: job.skillValidateStatus === 'done',
    mergeApiMethod: job.mergeApiMethod,
    mergeOutput: job.finalSkillContent,
    savedToStorage: extras?.savedToStorage ?? (job.saveStatus === 'done' ? true : undefined),
    storageError: extras?.storageError,
    finalSkillName: job.finalSkillName,
    finalCharCount: job.finalCharCount,
    errors: extras?.errors ?? (job.error ? [job.error] : []),
    errorDetails: extras?.errorDetails ?? (job.errorDetail ? [job.errorDetail] : []),
    durationMs: extras?.durationMs,
  };
}

export default function SkillMakerModal({
  open,
  onClose,
  apiKey,
  onOpenApiKeySheet,
  selectedModel,
  savedSkills,
  onSaveSkill,
  onDeleteSkill,
  onUseSkill,
  onOpenModelPicker,
  onTelemetryUpdate,
  onOpenDevPanel,
}: SkillMakerModalProps) {
  const [pickedFiles, setPickedFiles] = useState<PickedFileItem[]>([]);
  const [skillNameInput, setSkillNameInput] = useState('');
  const [isRunning, setIsRunning] = useState(false);
  const [statusNote, setStatusNote] = useState<string>('');
  const [runError, setRunError] = useState<string | null>(null);
  const [runErrorDetail, setRunErrorDetail] = useState<SkillMakerErrorDetail | null>(null);
  const [storageWarning, setStorageWarning] = useState<string | null>(null);
  const [generatedSkill, setGeneratedSkill] = useState<SavedSkill | null>(null);
  const [previewSkill, setPreviewSkill] = useState<SavedSkill | null>(null);
  const [videoLogs, setVideoLogs] = useState<SkillMakerVideoLog[]>([]);
  const [activeJob, setActiveJob] = useState<SkillMakerJob | null>(null);
  const [recoveredJob, setRecoveredJob] = useState<SkillMakerJob | null>(null);
  const [missingFileVideoId, setMissingFileVideoId] = useState<string | null>(null);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const reattachInputRef = useRef<HTMLInputElement>(null);
  const inFlightRef = useRef(false);
  const fileMapRef = useRef<Map<string, File>>(new Map());
  const holderIdRef = useRef<string>('');

  useEffect(() => {
    if (!holderIdRef.current) {
      holderIdRef.current = `tab-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    }
  }, []);

  // Recover the most recent valid incomplete job from IndexedDB when Skill Maker opens
  useEffect(() => {
    if (!open || inFlightRef.current) return;
    let cancelled = false;
    void loadLatestResumableJob().then((job) => {
      if (cancelled || !job) return;
      setRecoveredJob(job);
      setActiveJob(job);
      setVideoLogs(job.videos.map((v) => jobVideoToLog(v)));
      if (job.desiredName) {
        setSkillNameInput((prev) => prev || job.desiredName || '');
      }
      if (job.finalSkillContent && job.finalSkillName) {
        const preview: SavedSkill = {
          id: job.finalSkillId ?? job.id,
          name: job.finalSkillName,
          content: job.finalSkillContent,
          createdAt: job.updatedAt,
          modelId: job.modelId,
          sourceVideoNames: job.videos.map((v) => v.fileName),
          charCount: job.finalCharCount ?? job.finalSkillContent.length,
        };
        setGeneratedSkill(preview);
        setPreviewSkill(preview);
      }
      if (job.error) {
        setRunError(job.error);
        setRunErrorDetail(job.errorDetail ?? null);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !isRunning) onClose();
    };
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [open, isRunning, onClose]);

  const handleFilesSelected = (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;
    const additions: PickedFileItem[] = [];
    for (let i = 0; i < fileList.length; i += 1) {
      const f = fileList.item(i);
      if (!f) continue;
      const id = makeClientId('vid', String(i));
      fileMapRef.current.set(id, f);
      additions.push({ id, file: f });
    }
    setPickedFiles((prev) => [...prev, ...additions]);
    setRunError(null);
    setRunErrorDetail(null);
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
    }
  };

  const handleReattachFile = async (fileList: FileList | null) => {
    const file = fileList?.item(0);
    if (!file || !missingFileVideoId) return;
    const targetId = missingFileVideoId;
    fileMapRef.current.set(targetId, file);
    if (reattachInputRef.current) {
      reattachInputRef.current.value = '';
    }

    const job = activeJob ?? recoveredJob;
    if (job) {
      const mimeType = resolveVideoMimeType(file);
      const savedBlob = await saveVideoBlobCheckpoint(job.id, targetId, file, mimeType);
      const updated: SkillMakerJob = {
        ...job,
        videos: job.videos.map((v) =>
          v.id === targetId
            ? {
                ...v,
                hasStoredBlob: savedBlob.ok,
                error: undefined,
                errorDetail: undefined,
              }
            : v
        ),
        error: undefined,
        errorDetail: undefined,
      };
      await saveJobCheckpoint(updated);
      setActiveJob(updated);
      setRecoveredJob(updated);
      setVideoLogs(updated.videos.map((v) => jobVideoToLog(v)));
    }
    setMissingFileVideoId(null);
    setRunError(null);
    setRunErrorDetail(null);
  };

  const handleRemoveFile = (id: string) => {
    fileMapRef.current.delete(id);
    setPickedFiles((prev) => prev.filter((item) => item.id !== id));
  };

  const handleDiscardJob = async () => {
    if (inFlightRef.current) return;
    const jobToDiscard = activeJob ?? recoveredJob;
    if (jobToDiscard) {
      await cleanupJobMediaAndDelete(jobToDiscard.id);
    }
    setActiveJob(null);
    setRecoveredJob(null);
    setMissingFileVideoId(null);
    setVideoLogs([]);
    setRunError(null);
    setRunErrorDetail(null);
    setStorageWarning(null);
    setStatusNote('');
    setGeneratedSkill(null);
  };

  const emitTelemetry = useCallback(
    (snapshot: SkillMakerTelemetry) => {
      onTelemetryUpdate(snapshot);
    },
    [onTelemetryUpdate]
  );

  const runJobPipeline = useCallback(
    async (baseJob: SkillMakerJob, isResume: boolean) => {
      if (inFlightRef.current) return;
      inFlightRef.current = true;

      const activeApiKey = apiKey.trim();
      const effectiveModelId = (selectedModel?.id || baseJob.modelId).trim();
      const resumeInfo = describeResumePoint(baseJob);
      const holderId = holderIdRef.current || makeClientId('tab');
      holderIdRef.current = holderId;

      // Save stage alone doesn't require an API key or model
      const needsGemini = resumeInfo.stage !== 'save' && resumeInfo.stage !== 'skill_validate';
      if (needsGemini && !activeApiKey) {
        inFlightRef.current = false;
        onOpenApiKeySheet();
        return;
      }
      if (needsGemini && !effectiveModelId) {
        inFlightRef.current = false;
        onOpenModelPicker();
        return;
      }

      const lockResult = await acquireJobLock(baseJob.id, holderId);
      if (!lockResult.ok) {
        inFlightRef.current = false;
        setRunError(lockResult.reason);
        setRunErrorDetail({
          step: 'lock',
          category: 'locked',
          retryable: true,
          userHint: 'Wait for the other tab to finish, then tap Retry.',
          message: lockResult.reason,
        });
        return;
      }

      const lockRenewTimer = window.setInterval(() => {
        void renewJobLock(baseJob.id, holderId);
      }, 15_000);

      const runStart = getNowMs();
      const reusedStages: string[] = [];
      const errorsList: string[] = [];
      const errorDetailsList: SkillMakerErrorDetail[] = [];

      let job: SkillMakerJob = {
        ...baseJob,
        status: 'running',
        modelId: effectiveModelId || baseJob.modelId,
        error: undefined,
        errorDetail: undefined,
      };

      const syncUiAndPersist = async (checkpointLabel?: string) => {
        if (checkpointLabel) {
          job = { ...job, lastCheckpoint: checkpointLabel };
        }
        setActiveJob(job);
        setVideoLogs(job.videos.map((v) => jobVideoToLog(v)));
        emitTelemetry(
          buildTelemetryFromJob(job, {
            resumedFromStage: isResume ? resumeInfo.label : undefined,
            reusedStages: reusedStages.length > 0 ? [...reusedStages] : undefined,
            errors: errorsList,
            errorDetails: errorDetailsList,
          })
        );
        await saveJobCheckpoint(job);
      };

      const patchVideo = async (
        idx: number,
        patch: Partial<SkillMakerCheckpointVideo>,
        stagePatch?: Partial<SkillMakerCheckpointVideo['stages']>,
        checkpointLabel?: string
      ) => {
        job = {
          ...job,
          currentVideoIndex: idx,
          videos: job.videos.map((v, i) =>
            i === idx
              ? {
                  ...v,
                  ...patch,
                  stages: stagePatch ? { ...v.stages, ...stagePatch } : v.stages,
                }
              : v
          ),
        };
        await syncUiAndPersist(checkpointLabel);
      };

      const recordError = (detail: SkillMakerErrorDetail) => {
        const safeMsg = redactSecretText(detail.message, activeApiKey);
        if (!errorsList.includes(safeMsg)) errorsList.push(safeMsg);
        errorDetailsList.push({ ...detail, message: safeMsg });
      };

      setIsRunning(true);
      setRunError(null);
      setRunErrorDetail(null);
      setStorageWarning(null);
      setMissingFileVideoId(null);
      setRecoveredJob(null);

      if (isResume) {
        setStatusNote(`Resuming from ${resumeInfo.label}…`);
      } else {
        setGeneratedSkill(null);
        setPreviewSkill(null);
        setStatusNote('Initializing checkpointed Skill Maker job…');
      }

      await syncUiAndPersist(
        isResume ? `Resuming at ${resumeInfo.label}` : 'Job started'
      );

      try {
        // ============================================================
        // PER-VIDEO STAGES 1 → 6 (Sequential across videos for mobile RAM safety)
        // ============================================================
        for (let i = 0; i < job.videos.length; i += 1) {
          const v = job.videos[i];
          const vNum = i + 1;
          const label = `Video ${vNum}/${job.videos.length} (${v.fileName})`;

          // Skip completely finished & validated videos immediately!
          if (v.stages.analysis_validate === 'done' && v.analysisOutput) {
            const check = validateAnalysisOutput(v.analysisOutput);
            if (check.ok) {
              reusedStages.push(`Video ${vNum} analysis`);
              continue;
            }
          }

          let activeStage: SkillMakerStageKey = 'validate';
          job = { ...job, currentVideoIndex: i };

          const getVideoFile = async (): Promise<File | null> => {
            const inMem = fileMapRef.current.get(v.id);
            if (inMem) return inMem;
            const fromDb = await loadVideoFileFromCheckpoint(job.id, v.id);
            if (fromDb) {
              fileMapRef.current.set(v.id, fromDb);
              return fromDb;
            }
            return null;
          };

          try {
            // ---------- STAGE 1: VIDEO VALIDATION ----------
            activeStage = 'validate';
            let localFile: File | null = null;

            if (job.videos[i].stages.validate !== 'done') {
              job = { ...job, currentStage: 'validate' };
              setStatusNote(`${label}: validating file…`);
              await patchVideo(i, { error: undefined, errorDetail: undefined }, { validate: 'running' });

              localFile = await getVideoFile();
              if (!localFile) {
                setMissingFileVideoId(v.id);
                throw new SkillMakerRequestError({
                  step: 'validate',
                  stage: 'validate',
                  category: 'validation_failed',
                  retryable: true,
                  userHint: 'Re-select this video file to continue from the checkpoint.',
                  message: `Video file "${v.fileName}" is no longer in browser memory or IndexedDB.`,
                });
              }

              validateVideoFileInput(localFile);
              const mimeType = resolveVideoMimeType(localFile);
              const blobSave = await saveVideoBlobCheckpoint(job.id, v.id, localFile, mimeType);
              await patchVideo(
                i,
                {
                  mimeType,
                  sizeBytes: localFile.size,
                  hasStoredBlob: blobSave.ok,
                },
                { validate: 'done' },
                `Video ${vNum} validated`
              );
            } else {
              reusedStages.push(`Video ${vNum} validation`);
            }

            // Inner loop allows ONE automatic recovery re-upload if a checkpointed Gemini file expired
            let expiredRecoveryAttempted = false;
            while (true) {
              const curV = job.videos[i];
              let uploadedInfo: UploadedGeminiFile | null = null;
              let pendingFramePromise: Promise<VideoFrameExtractionResult> | null = null;
              let usedFrameResult: {
                durationSec: number;
                width: number;
                height: number;
                burstCount: number;
                burstTimestamps: number[];
                skippedDuplicateCount: number;
                frames: VideoFrameExtractionResult['frames'];
              } | null = null;

              // ---------- CHECK EXISTING GEMINI FILE IF UPLOADED ----------
              if (
                curV.stages.upload === 'done' &&
                curV.uploadedFileName &&
                curV.stages.processing === 'done' &&
                curV.uploadedFileUri
              ) {
                setStatusNote(`${label}: verifying saved Gemini file resource…`);
                const verify = await verifyGeminiFileStatus(
                  activeApiKey,
                  curV.uploadedFileName
                );
                if (verify.exists && verify.file.state === 'ACTIVE' && verify.file.uri) {
                  uploadedInfo = verify.file;
                  reusedStages.push(`Video ${vNum} upload`);
                } else if (verify.exists && verify.file.state === 'PROCESSING') {
                  uploadedInfo = verify.file;
                  await patchVideo(i, { fileState: 'PROCESSING' }, { processing: 'pending' });
                } else {
                  // File expired or deleted on Google servers — re-upload ONLY this video
                  await patchVideo(
                    i,
                    {
                      uploadedFileName: undefined,
                      uploadedFileUri: undefined,
                      fileState: 'EXPIRED',
                      uploadProgressPct: 0,
                    },
                    { upload: 'pending', processing: 'pending' },
                    `Video ${vNum} resource expired — re-uploading`
                  );
                }
              }

              // ---------- STAGE 2: VIDEO UPLOAD ----------
              if (!uploadedInfo && job.videos[i].stages.upload !== 'done') {
                activeStage = 'upload';
                job = { ...job, currentStage: 'upload' };
                localFile = localFile ?? (await getVideoFile());
                if (!localFile) {
                  setMissingFileVideoId(v.id);
                  throw new SkillMakerRequestError({
                    step: 'upload',
                    stage: 'upload',
                    category: 'expired_file',
                    retryable: true,
                    userHint: 'Re-select this video file so only this video can be re-uploaded.',
                    message: `Cannot re-upload "${v.fileName}" because the local file is no longer cached in IndexedDB.`,
                  });
                }

                const mimeType = job.videos[i].mimeType || resolveVideoMimeType(localFile);
                setStatusNote(`${label}: uploading directly to Google…`);
                await patchVideo(
                  i,
                  { uploadProgressPct: 0, uploadBytesSent: 0, error: undefined, errorDetail: undefined },
                  { upload: 'running' }
                );

                const uploadOut = await uploadVideoBytesOnly({
                  apiKey: activeApiKey,
                  file: localFile,
                  mimeType,
                  onProgress: (progress) => {
                    job = {
                      ...job,
                      videos: job.videos.map((item, idx) =>
                        idx === i
                          ? {
                              ...item,
                              uploadMethod: progress.method,
                              uploadProgressPct: progress.pct,
                              uploadBytesSent: progress.bytesSent,
                            }
                          : item
                      ),
                    };
                    setVideoLogs(job.videos.map((item) => jobVideoToLog(item)));
                    if (progress.method === 'resumable-fetch-8mb' && progress.pct !== undefined) {
                      setStatusNote(
                        `${label}: uploading in 8 MB chunks (${progress.pct}%)…`
                      );
                    } else {
                      setStatusNote(`${label}: uploading directly to Google…`);
                    }
                  },
                });

                uploadedInfo = uploadOut.file;
                await patchVideo(
                  i,
                  {
                    uploadMethod: uploadOut.uploadMethod,
                    uploadProgressPct: 100,
                    uploadBytesSent: localFile.size,
                    uploadedFileName: uploadedInfo.name,
                    uploadedFileUri: uploadedInfo.uri,
                    uploadedAtMs: getNowMs(),
                    mimeType: uploadedInfo.mimeType,
                    fileState: uploadedInfo.state,
                  },
                  { upload: 'done' },
                  `Video ${vNum} uploaded`
                );
              } else if (!uploadedInfo && job.videos[i].uploadedFileName) {
                // Upload already succeeded previously; resume directly at processing check
                uploadedInfo = {
                  name: job.videos[i].uploadedFileName!,
                  uri: job.videos[i].uploadedFileUri ?? '',
                  mimeType: job.videos[i].mimeType,
                  state: job.videos[i].fileState ?? 'PROCESSING',
                };
              }

              // ---------- STAGE 3: GEMINI FILE PROCESSING (+ safe overlap with local Stage 4) ----------
              if (
                uploadedInfo &&
                (job.videos[i].stages.processing !== 'done' || uploadedInfo.state !== 'ACTIVE')
              ) {
                activeStage = 'processing';
                job = { ...job, currentStage: 'processing' };
                await patchVideo(i, { fileState: uploadedInfo.state }, { processing: 'running' });

                // Overlap local frame extraction ONLY for this single active video while waiting on Google's server processing!
                if (job.videos[i].stages.frames !== 'done') {
                  const frameCandidateFile = localFile ?? (await getVideoFile());
                  if (frameCandidateFile) {
                    await patchVideo(i, {}, { frames: 'running' });
                    pendingFramePromise = extractBurstFramesFromVideo(
                      frameCandidateFile,
                      (msg) => {
                        setStatusNote(`${label}: ${msg} (while Gemini processes)`);
                      }
                    );
                  }
                }

                setStatusNote(
                  `${label}: waiting for Gemini ACTIVE state (${uploadedInfo.state})…`
                );

                try {
                  uploadedInfo = await waitGeminiFileActive({
                    apiKey: activeApiKey,
                    fileName: uploadedInfo.name,
                    initialFile: uploadedInfo,
                    displayFileName: v.fileName,
                    onStateChange: (st, uri, name) => {
                      job = {
                        ...job,
                        videos: job.videos.map((item, idx) =>
                          idx === i
                            ? {
                                ...item,
                                fileState: st,
                                uploadedFileUri: uri,
                                uploadedFileName: name,
                              }
                            : item
                        ),
                      };
                      setVideoLogs(job.videos.map((item) => jobVideoToLog(item)));
                      if (st !== 'ACTIVE') {
                        setStatusNote(`${label}: Gemini processing (${st})…`);
                      }
                    },
                  });
                } catch (procErr) {
                  // Prevent unhandled rejection if frame extraction also fails
                  if (pendingFramePromise) {
                    await pendingFramePromise
                      .then(async (extracted) => {
                        await saveFrameSetCheckpoint(job.id, v.id, extracted);
                        await patchVideo(
                          i,
                          {
                            durationSec: extracted.durationSec,
                            width: extracted.width,
                            height: extracted.height,
                            hasStoredFrames: true,
                            frameCount: extracted.frames.length,
                            skippedDuplicateCount: extracted.skippedDuplicateCount,
                            burstCount: extracted.burstCount,
                            burstTimestamps: extracted.burstTimestamps,
                          },
                          { frames: 'done' },
                          `Video ${vNum} frames cached`
                        );
                      })
                      .catch(() => {
                        // processing error takes precedence
                      });
                    pendingFramePromise = null;
                  }
                  throw procErr;
                }

                await patchVideo(
                  i,
                  {
                    uploadedFileName: uploadedInfo.name,
                    uploadedFileUri: uploadedInfo.uri,
                    mimeType: uploadedInfo.mimeType,
                    fileState: 'ACTIVE',
                  },
                  { processing: 'done' },
                  `Video ${vNum} file ACTIVE`
                );
              }

              // ---------- STAGE 4: FRAME EXTRACTION ----------
              activeStage = 'frames';
              if (job.videos[i].stages.frames === 'done' && job.videos[i].hasStoredFrames) {
                const cachedFrames = await loadFrameSetFromCheckpoint(job.id, v.id);
                if (cachedFrames) {
                  usedFrameResult = cachedFrames;
                  reusedStages.push(`Video ${vNum} frames`);
                } else {
                  await patchVideo(i, { hasStoredFrames: false }, { frames: 'pending' });
                }
              }

              if (!usedFrameResult) {
                job = { ...job, currentStage: 'frames' };
                let extracted: VideoFrameExtractionResult;
                if (pendingFramePromise) {
                  setStatusNote(`${label}: finishing frame extraction…`);
                  extracted = await pendingFramePromise;
                  pendingFramePromise = null;
                } else {
                  localFile = localFile ?? (await getVideoFile());
                  if (!localFile) {
                    setMissingFileVideoId(v.id);
                    throw new SkillMakerRequestError({
                      step: 'frames',
                      stage: 'frames',
                      category: 'frame_extract_failed',
                      retryable: true,
                      userHint: 'Re-select this video file to extract frames and continue.',
                      message: `Cannot extract frames for "${v.fileName}" because the video file is not available locally.`,
                    });
                  }
                  setStatusNote(`${label}: extracting smart keyframe bursts…`);
                  await patchVideo(i, {}, { frames: 'running' });
                  extracted = await extractBurstFramesFromVideo(localFile, (msg) => {
                    setStatusNote(`${label}: ${msg}`);
                  });
                }

                const framesSaved = await saveFrameSetCheckpoint(job.id, v.id, extracted);
                usedFrameResult = extracted;

                await patchVideo(
                  i,
                  {
                    durationSec: extracted.durationSec,
                    width: extracted.width,
                    height: extracted.height,
                    hasStoredFrames: framesSaved,
                    frameCount: extracted.frames.length,
                    skippedDuplicateCount: extracted.skippedDuplicateCount,
                    burstCount: extracted.burstCount,
                    burstTimestamps: extracted.burstTimestamps,
                  },
                  { frames: 'done' },
                  `Video ${vNum} frames extracted (${extracted.frames.length})`
                );
              }

              if (!uploadedInfo || !uploadedInfo.uri) {
                throw new SkillMakerRequestError({
                  step: 'file_verify',
                  stage: 'processing',
                  category: 'expired_file',
                  retryable: true,
                  message: `Uploaded Gemini file URI missing for "${v.fileName}".`,
                });
              }

              // ---------- STAGE 5: VIDEO ANALYSIS ----------
              activeStage = 'analyze';
              let analysisText = job.videos[i].analysisOutput ?? '';
              let analysisMethod = job.videos[i].analysisApiMethod;

              if (job.videos[i].stages.analyze !== 'done' || !analysisText) {
                job = { ...job, currentStage: 'analyze' };
                setStatusNote(
                  `${label}: analyzing video + ${usedFrameResult.frames.length} frames with ${job.modelId}…`
                );
                await patchVideo(
                  i,
                  { error: undefined, errorDetail: undefined },
                  { analyze: 'running' }
                );

                try {
                  const res = await analyzeReferenceVideoClient({
                    apiKey: activeApiKey,
                    modelId: job.modelId,
                    fileName: v.fileName,
                    uploadedFile: uploadedInfo,
                    durationSec: usedFrameResult.durationSec,
                    width: usedFrameResult.width,
                    height: usedFrameResult.height,
                    frames: usedFrameResult.frames,
                    videoIndex: i,
                    totalVideos: job.videos.length,
                  });
                  analysisText = res.text;
                  analysisMethod = res.apiMethod;
                } catch (analyzeErr) {
                  const wrapped = toSkillMakerError(
                    analyzeErr,
                    'analyze',
                    '',
                    activeApiKey,
                    'analyze'
                  );
                  if (
                    wrapped.detail.category === 'expired_file' &&
                    !expiredRecoveryAttempted
                  ) {
                    expiredRecoveryAttempted = true;
                    setStatusNote(
                      `${label}: Gemini file expired — re-uploading only this video…`
                    );
                    await patchVideo(
                      i,
                      {
                        uploadedFileName: undefined,
                        uploadedFileUri: undefined,
                        fileState: 'EXPIRED',
                      },
                      { upload: 'pending', processing: 'pending', analyze: 'pending' },
                      `Video ${vNum} expired — re-uploading`
                    );
                    continue;
                  }
                  throw wrapped;
                }

                // Release large base64 frames array reference ASAP
                usedFrameResult = null;

                await patchVideo(
                  i,
                  {
                    analysisOutput: analysisText,
                    analysisApiMethod: analysisMethod,
                  },
                  { analyze: 'done' },
                  `Video ${vNum} analyzed`
                );
              }

              // ---------- STAGE 6: ANALYSIS VALIDATION ----------
              activeStage = 'analysis_validate';
              job = { ...job, currentStage: 'analysis_validate' };
              await patchVideo(i, {}, { analysis_validate: 'running' });
              const analysisCheck = validateAnalysisOutput(analysisText);
              if (!analysisCheck.ok) {
                await patchVideo(
                  i,
                  { analysisOutput: undefined },
                  { analyze: 'pending', analysis_validate: 'failed' }
                );
                throw new SkillMakerRequestError({
                  step: 'analysis_validate',
                  stage: 'analysis_validate',
                  category: 'validation_failed',
                  retryable: true,
                  userHint: 'Analysis was incomplete. Tap Retry to repeat only this video analysis.',
                  message: analysisCheck.reason,
                });
              }

              await patchVideo(
                i,
                {
                  analysisCompletedAtMs: getNowMs(),
                  error: undefined,
                  errorDetail: undefined,
                },
                { analysis_validate: 'done' },
                `Video ${vNum} analysis validated`
              );

              // Release heavy video blob + frame buffers once validated analysis is safely checkpointed!
              fileMapRef.current.delete(v.id);
              await cleanupVideoMediaAfterAnalysis(job.id, v.id);
              break;
            }
          } catch (videoErr) {
            const wrapped = toSkillMakerError(
              videoErr,
              activeStage,
              '',
              activeApiKey,
              activeStage
            );
            const msg = redactSecretText(wrapped.message, activeApiKey);
            recordError({ ...wrapped.detail, message: msg });

            const failedStagePatch: Partial<SkillMakerCheckpointVideo['stages']> = {
              [activeStage]: 'failed',
            };
            await patchVideo(
              i,
              {
                error: msg,
                errorDetail: { ...wrapped.detail, message: msg },
              },
              failedStagePatch,
              `Failed at Video ${vNum} — ${getStageHumanLabel(activeStage)}`
            );

            job = {
              ...job,
              status: 'failed',
              currentStage: activeStage,
              currentVideoIndex: i,
              error: msg,
              errorDetail: { ...wrapped.detail, message: msg },
            };
            await syncUiAndPersist();
            throw wrapped;
          }
        }

        // ============================================================
        // STAGE 7: SKILL MERGING
        // ============================================================
        const validatedAnalyses = job.videos
          .filter((v) => v.stages.analysis_validate === 'done' && v.analysisOutput)
          .map((v) => ({
            fileName: v.fileName,
            durationSec: v.durationSec ?? 0,
            analysis: v.analysisOutput!,
          }));

        if (validatedAnalyses.length !== job.videos.length) {
          throw new SkillMakerRequestError({
            step: 'merge',
            stage: 'merge',
            category: 'validation_failed',
            retryable: true,
            message: `Only ${validatedAnalyses.length}/${job.videos.length} video analyses are validated.`,
          });
        }

        let skillContent = job.finalSkillContent ?? '';
        let skillName = job.finalSkillName ?? '';

        if (job.mergeStatus === 'done' && skillContent) {
          reusedStages.push('Skill merge');
        } else {
          job = {
            ...job,
            currentStage: 'merge',
            currentVideoIndex: undefined,
            mergeStatus: 'running',
            error: undefined,
            errorDetail: undefined,
          };
          setStatusNote(
            validatedAnalyses.length > 1
              ? `Merging ${validatedAnalyses.length} completed analyses into skill.md…`
              : 'Generating concrete skill.md…'
          );
          await syncUiAndPersist('Merging analyses');

          try {
            const merged = await mergeAnalysesIntoSkillMdClient({
              apiKey: activeApiKey,
              modelId: job.modelId,
              desiredName: job.desiredName || undefined,
              analyses: validatedAnalyses,
            });
            skillContent =
              merged.content.length > MAX_SKILL_CHARS
                ? merged.content.slice(0, MAX_SKILL_CHARS - 1).trim()
                : merged.content;
            skillName = merged.skillName;
            job = {
              ...job,
              mergeStatus: 'done',
              mergeApiMethod: merged.apiMethod,
              finalSkillName: skillName,
              finalSkillContent: skillContent,
              finalCharCount: skillContent.length,
            };
            await syncUiAndPersist('Skill merged');
          } catch (mergeErr) {
            const wrapped = toSkillMakerError(mergeErr, 'merge', '', activeApiKey, 'merge');
            const msg = redactSecretText(wrapped.message, activeApiKey);
            recordError({ ...wrapped.detail, message: msg });
            job = {
              ...job,
              status: 'failed',
              mergeStatus: 'failed',
              currentStage: 'merge',
              error: msg,
              errorDetail: { ...wrapped.detail, message: msg },
            };
            await syncUiAndPersist('Failed at Skill Merging');
            throw wrapped;
          }
        }

        // ============================================================
        // STAGE 8: FINAL SKILL VALIDATION
        // ============================================================
        if (job.skillValidateStatus !== 'done') {
          job = { ...job, currentStage: 'skill_validate', skillValidateStatus: 'running' };
          setStatusNote('Validating generated skill.md…');
          await syncUiAndPersist();

          const skillCheck = validateSkillOutput(skillContent);
          if (!skillCheck.ok) {
            const err = new SkillMakerRequestError({
              step: 'skill_validate',
              stage: 'skill_validate',
              category: 'validation_failed',
              retryable: true,
              userHint: 'Generated skill.md failed validation. Tap Retry to re-run only the merge step.',
              message: skillCheck.reason,
            });
            recordError(err.detail);
            job = {
              ...job,
              status: 'failed',
              mergeStatus: 'pending',
              skillValidateStatus: 'failed',
              currentStage: 'skill_validate',
              error: err.message,
              errorDetail: err.detail,
            };
            await syncUiAndPersist('Failed at Final Skill Validation');
            throw err;
          }

          job = { ...job, skillValidateStatus: 'done' };
          await syncUiAndPersist('Skill validated');
        }

        // ============================================================
        // STAGE 9: SAVE SKILL (Idempotent via job.finalSkillId)
        // ============================================================
        const finalSkill: SavedSkill = {
          id: job.finalSkillId ?? `sk-${job.id}`,
          name: skillName || job.finalSkillName || 'Custom Skill',
          content: skillContent,
          createdAt: job.createdAt,
          modelId: job.modelId,
          sourceVideoNames: job.videos.map((v) => v.fileName),
          charCount: skillContent.length,
        };

        // Immediately display preview & enable Download even if localStorage is full
        setGeneratedSkill(finalSkill);
        setPreviewSkill(finalSkill);

        job = { ...job, currentStage: 'save', saveStatus: 'running' };
        setStatusNote('Saving skill to library…');
        await syncUiAndPersist();

        const saveResult = onSaveSkill(finalSkill);
        if (!saveResult.ok) {
          const warning =
            saveResult.error ||
            'Browser storage is full. You can still preview and download skill.md.';
          const saveErrDetail: SkillMakerErrorDetail = {
            step: 'save',
            stage: 'save',
            category: 'storage_failed',
            retryable: true,
            userHint:
              'Delete an older saved skill or download skill.md below, then tap Retry to save without regenerating.',
            message: warning,
          };
          setStorageWarning(warning);
          setRunError(warning);
          setRunErrorDetail(saveErrDetail);
          recordError(saveErrDetail);
          job = {
            ...job,
            status: 'failed',
            saveStatus: 'failed',
            currentStage: 'save',
            error: warning,
            errorDetail: saveErrDetail,
          };
          await syncUiAndPersist('Merged skill preserved — save failed');
          setStatusNote('');
          emitTelemetry(
            buildTelemetryFromJob(job, {
              resumedFromStage: isResume ? resumeInfo.label : undefined,
              reusedStages,
              errors: errorsList,
              errorDetails: errorDetailsList,
              savedToStorage: false,
              storageError: warning,
              durationMs: getNowMs() - runStart,
            })
          );
          return;
        }

        // Complete! Clean up temporary IndexedDB job & media artifacts
        job = {
          ...job,
          status: 'complete',
          saveStatus: 'done',
          lastCheckpoint: 'Completed & saved',
          error: undefined,
          errorDetail: undefined,
        };
        setStatusNote('');
        setActiveJob(null);
        setRecoveredJob(null);
        setPickedFiles([]);
        fileMapRef.current.clear();

        emitTelemetry(
          buildTelemetryFromJob(job, {
            resumedFromStage: isResume ? resumeInfo.label : undefined,
            reusedStages,
            errors: errorsList,
            errorDetails: errorDetailsList,
            savedToStorage: true,
            durationMs: getNowMs() - runStart,
          })
        );

        await cleanupJobMediaAndDelete(job.id);
      } catch (err) {
        const wrapped =
          err instanceof SkillMakerRequestError
            ? err
            : toSkillMakerError(err, job.currentStage, '', activeApiKey, job.currentStage);
        const msg = redactSecretText(wrapped.message, activeApiKey);
        setRunError(msg);
        setRunErrorDetail({ ...wrapped.detail, message: msg });
        setStatusNote('');
        emitTelemetry(
          buildTelemetryFromJob(
            { ...job, status: 'failed', error: msg, errorDetail: wrapped.detail },
            {
              resumedFromStage: isResume ? resumeInfo.label : undefined,
              reusedStages,
              errors: errorsList.length > 0 ? errorsList : [msg],
              errorDetails: errorDetailsList.length > 0 ? errorDetailsList : [wrapped.detail],
              durationMs: getNowMs() - runStart,
            }
          )
        );
      } finally {
        window.clearInterval(lockRenewTimer);
        await releaseJobLock(baseJob.id, holderId);
        inFlightRef.current = false;
        setIsRunning(false);
      }
    },
    [apiKey, emitTelemetry, onOpenApiKeySheet, onOpenModelPicker, onSaveSkill, selectedModel]
  );

  const handleMakeSkill = async () => {
    if (isRunning || inFlightRef.current) return;

    const activeApiKey = apiKey.trim();
    if (!activeApiKey) {
      onOpenApiKeySheet();
      return;
    }

    if (!selectedModel) {
      onOpenModelPicker();
      return;
    }

    if (pickedFiles.length === 0) {
      setRunError('Pick at least one reference video first.');
      setRunErrorDetail(null);
      return;
    }

    const jobId = makeClientId('sm');
    const newJob = createSkillMakerJob({
      id: jobId,
      modelId: selectedModel.id,
      desiredName: skillNameInput.trim(),
      files: pickedFiles.map((p) => ({
        id: p.id,
        file: p.file,
        mimeType: resolveVideoMimeType(p.file),
      })),
    });

    await runJobPipeline(newJob, false);
  };

  const handleRetryOrResume = async () => {
    if (isRunning || inFlightRef.current) return;
    const jobToResume = activeJob ?? recoveredJob;
    if (!jobToResume) return;
    await runJobPipeline(jobToResume, true);
  };

  const activePreview = previewSkill ?? generatedSkill;
  const resumableJob = !isRunning && (activeJob ?? recoveredJob);
  const resumablePoint = resumableJob ? describeResumePoint(resumableJob) : null;

  return (
    <AnimatePresence>
      {open && (
        <div
          className="fixed inset-0 z-50 flex flex-col justify-end sm:items-center sm:justify-center"
          role="dialog"
          aria-modal="true"
          aria-label="Skill Maker"
        >
          <motion.button
            type="button"
            aria-label="Close Skill Maker"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.18 }}
            onClick={() => {
              if (!isRunning) onClose();
            }}
            className="absolute inset-0 bg-black/75 backdrop-blur-[2px]"
          />

          <motion.div
            initial={{ y: '100%', opacity: 0.92 }}
            animate={{ y: 0, opacity: 1 }}
            exit={{ y: '100%', opacity: 0.92 }}
            transition={{ duration: 0.24, ease: [0.16, 1, 0.3, 1] }}
            className="relative z-10 flex max-h-[92dvh] w-full max-w-2xl flex-col overflow-hidden rounded-t-3xl border border-[#232730] bg-[#121418] sm:max-h-[88vh] sm:rounded-2xl"
          >
            {/* Mobile handle */}
            <div className="flex justify-center pt-2.5 pb-1 sm:hidden">
              <div className="h-1 w-10 rounded-full bg-[#303642]" />
            </div>

            {/* Header */}
            <div className="flex items-center justify-between gap-3 border-b border-[#1D2028] px-4 py-3 sm:px-5">
              <div className="min-w-0">
                <h2 className="font-display text-base font-semibold tracking-tight text-[#F2F3F5]">
                  Skill Maker
                </h2>
                <p className="text-xs text-[#8E95A2]">
                  Turn reference videos into a reusable{' '}
                  <code className="font-mono text-[#CBD0DA]">skill.md</code>
                </p>
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => {
                    onOpenDevPanel();
                  }}
                  className="inline-flex min-h-[34px] items-center rounded-lg border border-[#262B36] bg-[#171A20] px-2.5 text-[11px] font-medium text-[#CBD0DA] transition-colors hover:bg-[#1E222B] hover:text-[#F2F3F5]"
                >
                  Dev Logs
                </button>
                <button
                  type="button"
                  onClick={onClose}
                  disabled={isRunning}
                  aria-label="Close"
                  className="flex h-10 w-10 items-center justify-center rounded-xl text-[#939AA8] transition-colors hover:bg-[#1C2028] hover:text-[#F2F3F5] disabled:opacity-40"
                >
                  <X className="h-5 w-5" />
                </button>
              </div>
            </div>

            {/* Hidden input for re-attaching a missing video file on resume */}
            <input
              ref={reattachInputRef}
              type="file"
              accept="video/*"
              onChange={(e) => void handleReattachFile(e.target.files)}
              className="hidden"
            />

            {/* Scrollable content */}
            <div className="flex-1 space-y-5 overflow-y-auto overscroll-contain px-4 py-4 sm:px-5">
              {/* Shared BYOK Gemini API key status */}
              <section className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[#232730] bg-[#0E1014] p-3 text-xs">
                <div className="flex min-w-0 items-center gap-2">
                  <KeyRound className="h-3.5 w-3.5 shrink-0 text-[#E5A93C]" />
                  {apiKey.trim() ? (
                    <span className="truncate font-mono text-[11px] text-emerald-300">
                      Key: {getMaskedApiKeyDisplay(apiKey)}
                    </span>
                  ) : (
                    <span className="text-[#F5C563]">
                      Gemini API key required for direct browser upload
                    </span>
                  )}
                </div>
                <button
                  type="button"
                  disabled={isRunning}
                  onClick={onOpenApiKeySheet}
                  className="shrink-0 rounded-lg border border-[#2B303C] bg-[#171A20] px-2.5 py-1.5 text-[11px] font-medium text-[#F2F3F5] transition-colors hover:bg-[#1E222B] disabled:opacity-40"
                >
                  {apiKey.trim() ? 'Change Key' : 'Add API Key'}
                </button>
              </section>

              {/* Resumable Checkpoint Recovery Banner */}
              {resumableJob && resumablePoint && !runError && (
                <section className="space-y-2.5 rounded-xl border border-[#E5A93C]/40 bg-[#E5A93C]/10 p-3 text-xs">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0 space-y-0.5">
                      <p className="font-semibold text-[#F5C563]">
                        Unfinished Skill Maker job found
                      </p>
                      <p className="text-[11px] text-[#E6E8EC]">
                        {resumablePoint.completedVideosCount}/{resumablePoint.totalVideos} video
                        {resumablePoint.totalVideos === 1 ? '' : 's'} analyzed · Resume from{' '}
                        <span className="font-mono text-[#F5C563]">{resumablePoint.label}</span>
                      </p>
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => void handleRetryOrResume()}
                        className="inline-flex min-h-[32px] items-center gap-1.5 rounded-lg bg-[#E5A93C] px-3 text-[11px] font-semibold text-[#0B0C0E] hover:bg-[#EEB854]"
                      >
                        <Play className="h-3 w-3 fill-current" />
                        <span>Resume</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleDiscardJob()}
                        className="inline-flex min-h-[32px] items-center rounded-lg border border-[#3A404D] px-2.5 text-[11px] text-[#CBD0DA] hover:bg-[#1A1E26]"
                      >
                        Discard
                      </button>
                    </div>
                  </div>
                </section>
              )}

              {/* Model selection prompt */}
              {!selectedModel && (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-500/35 bg-amber-950/20 px-3 py-2.5 text-xs text-amber-200">
                  <span>Select a Gemini model to analyze your videos.</span>
                  <button
                    type="button"
                    onClick={onOpenModelPicker}
                    className="inline-flex min-h-[32px] items-center gap-1.5 rounded-lg border border-[#E5A93C]/50 bg-[#E5A93C]/15 px-2.5 font-medium text-[#F5C563]"
                  >
                    <Cpu className="h-3.5 w-3.5" />
                    <span>Select Model</span>
                  </button>
                </div>
              )}

              {/* Pick Videos section */}
              <section className="space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <label
                    htmlFor="skill-maker-name"
                    className="text-xs font-medium text-[#CBD0DA]"
                  >
                    Skill name (optional)
                  </label>
                  {selectedModel && (
                    <span className="truncate font-mono text-[11px] text-[#7D8594]">
                      {selectedModel.id}
                    </span>
                  )}
                </div>
                <input
                  id="skill-maker-name"
                  type="text"
                  value={skillNameInput}
                  onChange={(e) => setSkillNameInput(e.target.value)}
                  disabled={isRunning}
                  placeholder="Auto-name from video style if left blank"
                  className="h-10 w-full rounded-xl border border-[#232730] bg-[#0B0C0E] px-3 text-sm text-[#F2F3F5] placeholder-[#666D7A] focus-visible:border-[#E5A93C] focus-visible:outline-none disabled:opacity-50"
                />

                <input
                  ref={fileInputRef}
                  type="file"
                  accept="video/*"
                  multiple
                  onChange={(e) => handleFilesSelected(e.target.files)}
                  className="hidden"
                />

                <div className="flex flex-wrap items-center gap-2 pt-1">
                  <button
                    type="button"
                    disabled={isRunning}
                    onClick={() => fileInputRef.current?.click()}
                    className="inline-flex min-h-[42px] items-center gap-2 rounded-xl border border-dashed border-[#383F4E] bg-[#0E1014] px-4 text-xs font-medium text-[#E6E8EC] transition-colors hover:border-[#E5A93C]/60 hover:bg-[#161A22] disabled:opacity-50"
                  >
                    {pickedFiles.length > 0 ? (
                      <Plus className="h-4 w-4 text-[#E5A93C]" />
                    ) : (
                      <Upload className="h-4 w-4 text-[#E5A93C]" />
                    )}
                    <span>
                      {pickedFiles.length > 0
                        ? 'Add more videos'
                        : 'Pick reference videos'}
                    </span>
                  </button>

                  {pickedFiles.length > 0 && !isRunning && (
                    <button
                      type="button"
                      onClick={() => {
                        fileMapRef.current.clear();
                        setPickedFiles([]);
                      }}
                      className="inline-flex min-h-[42px] items-center rounded-xl px-3 text-xs text-[#8E95A2] transition-colors hover:bg-[#1A1E26] hover:text-[#CBD0DA]"
                    >
                      Clear ({pickedFiles.length})
                    </button>
                  )}
                </div>

                {/* Selected or checkpointed video progress list */}
                {(videoLogs.length > 0 || pickedFiles.length > 0) && (
                  <ul className="divide-y divide-[#1A1D24] rounded-xl border border-[#1E222B] bg-[#0B0C0E]">
                    {(videoLogs.length > 0 && (isRunning || pickedFiles.length === 0)
                      ? videoLogs.map((log, idx) => ({
                          id: log.id,
                          fileName: log.fileName,
                          sizeBytes: log.sizeBytes,
                          log,
                          index: idx,
                          removable: false,
                        }))
                      : pickedFiles.map((item, idx) => ({
                          id: item.id,
                          fileName: item.file.name,
                          sizeBytes: item.file.size,
                          log: undefined as SkillMakerVideoLog | undefined,
                          index: idx,
                          removable: true,
                        }))
                    ).map((entry) => {
                      const log = entry.log;
                      const statusLabel = !log
                        ? 'Queued'
                        : log.error
                          ? `Failed (${getStageHumanLabel(log.currentStage ?? 'upload')})`
                          : log.analysisStatus === 'done'
                            ? 'Completed'
                            : log.analysisStatus === 'running'
                              ? 'Analyzing'
                              : log.frameExtractStatus === 'extracting'
                                ? 'Extracting frames'
                                : log.uploadStatus === 'processing'
                                  ? `Processing${log.fileState && log.fileState !== 'PROCESSING' ? ` (${log.fileState})` : ''}`
                                  : log.uploadStatus === 'uploading'
                                    ? log.uploadMethod === 'resumable-fetch-8mb' &&
                                      log.uploadProgressPct !== undefined
                                      ? `Uploading ${log.uploadProgressPct}%`
                                      : 'Uploading'
                                    : log.uploadStatus === 'active'
                                      ? 'File ready'
                                      : 'Pending';

                      return (
                        <li
                          key={entry.id}
                          className="flex items-center justify-between gap-3 px-3 py-2.5 text-xs"
                        >
                          <div className="flex min-w-0 items-center gap-2.5">
                            <Film className="h-4 w-4 shrink-0 text-[#E5A93C]" />
                            <div className="min-w-0">
                              <p className="truncate font-medium text-[#F2F3F5]">
                                {entry.index + 1}. {entry.fileName}
                              </p>
                              <p className="font-mono text-[11px] text-[#7D8594] tabular-nums">
                                {formatBytes(entry.sizeBytes)}
                                {log?.durationSec
                                  ? ` · ${log.durationSec.toFixed(1)}s`
                                  : ''}
                                {log?.frameCount
                                  ? ` · ${log.frameCount} frames`
                                  : ''}
                              </p>
                            </div>
                          </div>

                          <div className="flex shrink-0 items-center gap-2">
                            <span
                              className={`font-mono text-[10px] ${
                                log?.error
                                  ? 'text-rose-400'
                                  : log?.analysisStatus === 'done'
                                    ? 'text-emerald-400'
                                    : log
                                      ? 'text-[#E5A93C]'
                                      : 'text-[#8E95A2]'
                              }`}
                            >
                              {statusLabel}
                            </span>
                            {entry.removable && !isRunning && (
                              <button
                                type="button"
                                onClick={() => handleRemoveFile(entry.id)}
                                aria-label={`Remove ${entry.fileName}`}
                                className="flex h-8 w-8 items-center justify-center rounded-lg text-[#7D8594] hover:bg-[#1C2028] hover:text-rose-300"
                              >
                                <X className="h-3.5 w-3.5" />
                              </button>
                            )}
                          </div>
                        </li>
                      );
                    })}
                    {activeJob && (isRunning || pickedFiles.length === 0) && (
                      <li className="flex items-center justify-between gap-3 px-3 py-2 text-[11px] text-[#9DA5B4]">
                        <span>Skill Merge</span>
                        <span
                          className={`font-mono ${
                            activeJob.mergeStatus === 'done'
                              ? 'text-emerald-400'
                              : activeJob.mergeStatus === 'failed'
                                ? 'text-rose-400'
                                : activeJob.mergeStatus === 'running'
                                  ? 'text-[#E5A93C]'
                                  : 'text-[#7D8594]'
                          }`}
                        >
                          {activeJob.mergeStatus === 'done'
                            ? activeJob.saveStatus === 'failed'
                              ? 'Merged (Save Pending)'
                              : 'Completed'
                            : activeJob.mergeStatus === 'running'
                              ? 'Merging…'
                              : activeJob.mergeStatus === 'failed'
                                ? 'Failed'
                                : 'Pending'}
                        </span>
                      </li>
                    )}
                  </ul>
                )}

                {/* Make Skill CTA */}
                <button
                  type="button"
                  disabled={isRunning || pickedFiles.length === 0}
                  onClick={() => void handleMakeSkill()}
                  className="inline-flex min-h-[46px] w-full items-center justify-center gap-2 rounded-xl bg-[#E5A93C] px-4 text-sm font-semibold text-[#0B0C0E] transition-colors hover:bg-[#EEB854] disabled:cursor-not-allowed disabled:bg-[#232730] disabled:text-[#666D7A]"
                >
                  {isRunning ? (
                    <>
                      <Loader2 className="h-4 w-4 animate-spin" />
                      <span>Making Skill…</span>
                    </>
                  ) : (
                    <>
                      <Wand2 className="h-4 w-4" />
                      <span>
                        Make Skill
                        {pickedFiles.length > 0
                          ? ` (${pickedFiles.length} video${pickedFiles.length > 1 ? 's' : ''})`
                          : ''}
                      </span>
                    </>
                  )}
                </button>

                {statusNote && (
                  <p className="flex items-center gap-2 text-xs text-[#E5A93C]">
                    <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
                    <span className="min-w-0 truncate">{statusNote}</span>
                  </p>
                )}
              </section>

              {/* Run Error with Checkpoint Retry */}
              {runError && (
                <div className="space-y-2.5 rounded-xl border border-rose-500/35 bg-rose-950/25 p-3 text-xs text-rose-200">
                  <div className="flex flex-wrap items-center justify-between gap-2 font-semibold text-rose-300">
                    <div className="flex items-center gap-1.5">
                      <XCircle className="h-4 w-4 shrink-0" />
                      <span>
                        {runErrorDetail?.category === 'storage_failed'
                          ? 'Skill generated — save failed'
                          : 'Skill creation paused'}
                      </span>
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      {resumableJob && resumablePoint && (
                        <button
                          type="button"
                          onClick={() => void handleRetryOrResume()}
                          className="inline-flex items-center gap-1 rounded-md bg-[#E5A93C] px-2.5 py-1 text-[11px] font-semibold text-[#0B0C0E] hover:bg-[#EEB854]"
                        >
                          <RotateCcw className="h-3 w-3" />
                          <span>Retry</span>
                        </button>
                      )}
                      {missingFileVideoId && (
                        <button
                          type="button"
                          onClick={() => reattachInputRef.current?.click()}
                          className="rounded-md border border-amber-400/50 bg-amber-950/40 px-2 py-1 text-[11px] font-medium text-amber-200 hover:bg-amber-900/50"
                        >
                          Re-select Video
                        </button>
                      )}
                      {resumableJob && (
                        <button
                          type="button"
                          onClick={() => void handleDiscardJob()}
                          className="rounded-md border border-rose-400/30 px-2 py-1 text-[11px] font-medium text-rose-200 hover:bg-rose-900/40"
                        >
                          Discard
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={onOpenDevPanel}
                        className="rounded-md border border-rose-400/30 bg-rose-950/40 px-2 py-1 text-[11px] font-medium text-rose-200 hover:bg-rose-900/50"
                      >
                        Dev Logs
                      </button>
                    </div>
                  </div>

                  {resumablePoint && (
                    <p className="text-[11px] text-amber-200">
                      Next Retry will resume:{' '}
                      <span className="font-mono font-semibold">{resumablePoint.label}</span>{' '}
                      ({resumablePoint.completedVideosCount}/{resumablePoint.totalVideos} video
                      {resumablePoint.totalVideos === 1 ? '' : 's'} already completed)
                    </p>
                  )}

                  {runErrorDetail?.userHint && (
                    <p className="text-[11px] leading-relaxed text-[#E6E8EC]">
                      {runErrorDetail.userHint}
                    </p>
                  )}

                  {runErrorDetail ? (
                    <dl className="space-y-1 font-mono text-[11px]">
                      <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5">
                        <span>
                          <span className="text-rose-300/80">Step: </span>
                          <span>{runErrorDetail.step}</span>
                        </span>
                        {runErrorDetail.category && (
                          <span>
                            <span className="text-rose-300/80">Type: </span>
                            <span>{runErrorDetail.category}</span>
                          </span>
                        )}
                        {runErrorDetail.status !== undefined && (
                          <span>HTTP {runErrorDetail.status}</span>
                        )}
                      </div>
                      {runErrorDetail.url && (
                        <div className="break-all">
                          <span className="text-rose-300/80">URL: </span>
                          <span>{runErrorDetail.url}</span>
                        </div>
                      )}
                      {runErrorDetail.responseText && (
                        <pre className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-rose-500/25 bg-[#0B0C0E] p-2 text-[11px] text-rose-100">
                          {runErrorDetail.responseText}
                        </pre>
                      )}
                    </dl>
                  ) : (
                    <pre className="whitespace-pre-wrap break-words font-mono text-[11px]">
                      {runError}
                    </pre>
                  )}
                </div>
              )}

              {/* Storage Full Warning (Download & Retry Save still available) */}
              {storageWarning && (
                <div className="rounded-xl border border-amber-500/40 bg-amber-950/25 p-3 text-xs text-amber-200">
                  <div className="flex items-center gap-1.5 font-semibold text-amber-300">
                    <AlertTriangle className="h-4 w-4 shrink-0" />
                    <span>Could not save to browser storage</span>
                  </div>
                  <p className="mt-1 leading-relaxed">{storageWarning}</p>
                </div>
              )}

              {/* Preview generated or selected skill.md */}
              {activePreview && (
                <section className="space-y-2.5 rounded-xl border border-emerald-500/30 bg-[#0E1014] p-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5 text-xs font-semibold text-emerald-300">
                        <CheckCircle2 className="h-4 w-4 shrink-0" />
                        <span className="truncate">{activePreview.name}</span>
                      </div>
                      <p className="mt-0.5 font-mono text-[11px] text-[#8E95A2] tabular-nums">
                        {activePreview.charCount.toLocaleString()} / {MAX_SKILL_CHARS.toLocaleString()} chars
                        {activePreview.sourceVideoNames.length > 0
                          ? ` · ${activePreview.sourceVideoNames.length} source video${activePreview.sourceVideoNames.length > 1 ? 's' : ''}`
                          : ''}
                      </p>
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() =>
                          downloadSkillMarkdown(activePreview.name, activePreview.content)
                        }
                        className="inline-flex min-h-[34px] items-center gap-1.5 rounded-lg border border-[#E5A93C]/50 bg-[#E5A93C]/15 px-3 text-xs font-medium text-[#F5C563] transition-colors hover:bg-[#E5A93C]/25"
                      >
                        <Download className="h-3.5 w-3.5" />
                        <span>Download skill.md</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          onUseSkill(activePreview);
                          onClose();
                        }}
                        className="inline-flex min-h-[34px] items-center rounded-lg border border-[#2C3340] bg-[#181C24] px-3 text-xs font-medium text-[#F2F3F5] transition-colors hover:bg-[#222733]"
                      >
                        Use Style
                      </button>
                    </div>
                  </div>
                  <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-[#1E222B] bg-[#0B0C0E] p-3 font-mono text-[11px] leading-relaxed text-[#D8DCE4]">
                    {activePreview.content}
                  </pre>
                </section>
              )}

              {/* Saved Skills Library */}
              {savedSkills.length > 0 && (
                <section className="space-y-2 border-t border-[#1D2028] pt-4">
                  <h3 className="text-xs font-semibold text-[#CBD0DA]">
                    My Skills ({savedSkills.length})
                  </h3>
                  <ul className="divide-y divide-[#1A1D24] rounded-xl border border-[#1E222B] bg-[#0B0C0E]">
                    {savedSkills.map((sk) => (
                      <li
                        key={sk.id}
                        className="flex items-center justify-between gap-2 px-3 py-2.5 text-xs"
                      >
                        <button
                          type="button"
                          onClick={() => setPreviewSkill(sk)}
                          className="min-w-0 flex-1 text-left"
                        >
                          <p className="truncate font-medium text-[#F2F3F5]">
                            {sk.name}
                          </p>
                          <p className="font-mono text-[11px] text-[#7D8594] tabular-nums">
                            {sk.charCount.toLocaleString()} chars ·{' '}
                            {sk.sourceVideoNames.length} video
                            {sk.sourceVideoNames.length === 1 ? '' : 's'}
                          </p>
                        </button>
                        <div className="flex shrink-0 items-center gap-1">
                          <button
                            type="button"
                            onClick={() => downloadSkillMarkdown(sk.name, sk.content)}
                            title="Download skill.md"
                            aria-label={`Download ${sk.name}`}
                            className="flex h-8 w-8 items-center justify-center rounded-lg text-[#939AA8] hover:bg-[#1C2028] hover:text-[#F2F3F5]"
                          >
                            <Download className="h-3.5 w-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              if (previewSkill?.id === sk.id) setPreviewSkill(null);
                              onDeleteSkill(sk.id);
                            }}
                            title="Delete skill"
                            aria-label={`Delete ${sk.name}`}
                            className="flex h-8 w-8 items-center justify-center rounded-lg text-[#939AA8] hover:bg-[#1C2028] hover:text-rose-300"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </li>
                    ))}
                  </ul>
                </section>
              )}
            </div>
          </motion.div>
        </div>
      )}
    </AnimatePresence>
  );
}
