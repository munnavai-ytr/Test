export interface StyleEntry {
  nameEn: string;
  nameZh: string;
  folder: string;
  category: string;
  formerly: string;
  demo: string;
  disabled: boolean;
  disabledReason?: string;
  styleMdPath: string;
  isCustomSkill?: boolean;
  skillId?: string;
}

export interface StyleCategoryGroup {
  category: string;
  styles: StyleEntry[];
}

export interface StylesListResponse {
  categories: StyleCategoryGroup[];
  totalCount: number;
  disabledCount: number;
  sourceUrl: string;
  sizeBytes: number;
  cached: boolean;
  fetchedAt: string;
  durationMs: number;
}

export interface StyleDocResponse {
  folder: string;
  fileName: string;
  sourceUrl: string;
  content: string;
  sizeBytes: number;
  cached: boolean;
  fetchedAt: string;
  durationMs: number;
}

export interface ShotItem {
  id: number;
  startSec: number;
  endSec: number;
  onScreenText: string;
  visuals: string;
  motion: string;
  transition: string;
}

export interface ShotPlan {
  title: string;
  language: string;
  totalDurationSec: number;
  uses3D: boolean;
  visualPalette: string[];
  typographyNotes: string;
  shots: ShotItem[];
}

export interface GeminiModelEntry {
  id: string;
  resourceName: string;
  displayName: string;
  description?: string;
  supportedActions?: string[];
}

export type GeminiApiMethod = 'interactions.create' | 'models.generateContent';

export interface PlanApiResponse {
  model: string;
  apiMethod?: GeminiApiMethod;
  systemInstruction: string;
  promptSent: string;
  rawResponse: string;
  plan: ShotPlan;
  durationMs: number;
}

export interface CodeApiResponse {
  model: string;
  apiMethod?: GeminiApiMethod;
  systemInstruction: string;
  promptSent: string;
  rawResponse: string;
  html: string;
  durationMs: number;
}

export interface FrameCheckSample {
  index: number;
  t: number;
  meanLuma: number;
  stdDevLuma: number;
  nonTransparentPct: number;
  diffFromPrev: number;
  diffFromFirst: number;
  blank: boolean;
  error?: string;
}

export interface FrameCheckResult {
  ok: boolean;
  errors: string[];
  warnings: string[];
  staticIssues: string[];
  canvasWidth: number;
  canvasHeight: number;
  contextType: string;
  dur: number;
  readyReached: boolean;
  frames: FrameCheckSample[];
  blankCount: number;
  maxDiff: number;
  durationMs: number;
}

export interface VideoRecordResult {
  blobUrl: string;
  mimeType: string;
  formatLabel: string;
  sizeBytes: number;
  durationSec: number;
  framesDrawn: number;
  recordingFps: number;
  wallTimeMs: number;
}

export type StepKey =
  | 'style_list'
  | 'style_md'
  | 'plan'
  | 'code'
  | 'check'
  | 'retry'
  | 'record';

export type StepStatus = 'pending' | 'running' | 'pass' | 'fail' | 'skipped';

export interface StepRecord {
  key: StepKey;
  label: string;
  status: StepStatus;
  durationMs?: number;
  detail?: string;
  error?: string;
}

export interface RetryAttemptLog {
  attempt: number;
  failureSummary: string;
  promptSent?: string;
  systemInstruction?: string;
  rawResponse?: string;
  code?: string;
  codeDurationMs?: number;
  apiMethod?: GeminiApiMethod;
  checkResult?: FrameCheckResult;
  checkDurationMs?: number;
  error?: string;
}

export interface RunDevTelemetry {
  modelId: string;
  planApiMethod?: GeminiApiMethod;
  codeApiMethod?: GeminiApiMethod;
  styleFileName?: string;
  styleFileSizeBytes?: number;
  styleSourceUrl?: string;
  styleCached?: boolean;
  planSystemInstruction?: string;
  planPromptSent?: string;
  planRawResponse?: string;
  plan?: ShotPlan;
  codeSystemInstruction?: string;
  codePromptSent?: string;
  codeRawResponse?: string;
  latestCode?: string;
  retries: RetryAttemptLog[];
  checkResult?: FrameCheckResult;
  video?: VideoRecordResult;
  errors: string[];
}

export interface ChatRunItem {
  id: string;
  createdAt: string;
  script: string;
  style: StyleEntry;
  status: 'running' | 'complete' | 'failed';
  recordProgress?: {
    pct: number;
    currentTime: number;
    dur: number;
    fps: number;
  };
  steps: StepRecord[];
  video?: VideoRecordResult;
  error?: string;
  dev: RunDevTelemetry;
}

export interface SavedSkill {
  id: string;
  name: string;
  content: string;
  createdAt: string;
  modelId: string;
  sourceVideoNames: string[];
  charCount: number;
}

export type SkillMakerStageKey =
  | 'validate'
  | 'upload'
  | 'processing'
  | 'frames'
  | 'analyze'
  | 'analysis_validate'
  | 'merge'
  | 'skill_validate'
  | 'save';

export type SkillMakerStageStatus =
  | 'pending'
  | 'running'
  | 'done'
  | 'failed'
  | 'skipped';

export type SkillMakerErrorCategory =
  | 'network'
  | 'upload_interrupted'
  | 'processing_failed'
  | 'rate_limit'
  | 'quota_exceeded'
  | 'invalid_api_key'
  | 'invalid_model'
  | 'expired_file'
  | 'empty_response'
  | 'frame_extract_failed'
  | 'validation_failed'
  | 'merge_failed'
  | 'storage_failed'
  | 'auth'
  | 'locked'
  | 'unknown';

export interface SkillMakerErrorDetail {
  step: string;
  stage?: SkillMakerStageKey;
  category?: SkillMakerErrorCategory;
  retryable?: boolean;
  userHint?: string;
  url?: string;
  status?: number;
  responseText?: string;
  message: string;
}

export interface SkillMakerVideoLog {
  id: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  durationSec?: number;
  currentStage?: SkillMakerStageKey;
  uploadStatus: 'pending' | 'uploading' | 'processing' | 'active' | 'failed';
  uploadMethod?: 'ai.files.upload' | 'resumable-fetch-8mb';
  uploadProgressPct?: number;
  uploadBytesSent?: number;
  uploadedFileUri?: string;
  uploadedFileName?: string;
  fileState?: string;
  frameExtractStatus: 'pending' | 'extracting' | 'done' | 'failed';
  frameCount: number;
  burstCount: number;
  burstTimestamps: number[];
  analysisStatus: 'pending' | 'running' | 'done' | 'failed';
  analysisValidated?: boolean;
  reusedUpload?: boolean;
  reusedFrames?: boolean;
  reusedAnalysis?: boolean;
  apiMethod?: GeminiApiMethod;
  analysisOutput?: string;
  error?: string;
  errorDetail?: SkillMakerErrorDetail;
}

export interface SkillMakerTelemetry {
  id: string;
  jobId?: string;
  startedAt: string;
  status: 'running' | 'complete' | 'failed';
  modelId: string;
  resumedFromStage?: string;
  reusedStages?: string[];
  videos: SkillMakerVideoLog[];
  mergeStatus: 'pending' | 'running' | 'done' | 'failed' | 'skipped';
  mergeValidated?: boolean;
  mergeApiMethod?: GeminiApiMethod;
  mergeOutput?: string;
  savedToStorage?: boolean;
  storageError?: string;
  finalSkillName?: string;
  finalCharCount?: number;
  errors: string[];
  errorDetails?: SkillMakerErrorDetail[];
  durationMs?: number;
}
