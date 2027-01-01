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
  Plus,
  Trash2,
  Upload,
  Wand2,
  X,
  XCircle,
} from 'lucide-react';
import { MAX_SKILL_CHARS, STORAGE_SKILL_MAKER_API_KEY } from '@/lib/constants';
import { formatBytes } from '@/lib/format';
import {
  SkillMakerRequestError,
  analyzeReferenceVideoClient,
  mergeAnalysesIntoSkillMdClient,
  redactSecretText,
  resolveVideoMimeType,
  toSkillMakerError,
  uploadVideoAndWaitActive,
} from '@/lib/skill-maker-client';
import { downloadSkillMarkdown } from '@/lib/skills-storage';
import { extractBurstFramesFromVideo } from '@/lib/video-frames';
import type {
  GeminiModelEntry,
  SavedSkill,
  SkillMakerErrorDetail,
  SkillMakerTelemetry,
  SkillMakerVideoLog,
} from '@/lib/types';

interface SkillMakerModalProps {
  open: boolean;
  onClose: () => void;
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

function makeVideoLog(item: PickedFileItem): SkillMakerVideoLog {
  return {
    id: item.id,
    fileName: item.file.name,
    mimeType: resolveVideoMimeType(item.file),
    sizeBytes: item.file.size,
    uploadStatus: 'pending',
    frameExtractStatus: 'pending',
    frameCount: 0,
    burstCount: 0,
    burstTimestamps: [],
    analysisStatus: 'pending',
  };
}

export default function SkillMakerModal({
  open,
  onClose,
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
  const [apiKey, setApiKey] = useState<string>(() => {
    if (typeof window === 'undefined') return '';
    try {
      return (window.localStorage.getItem(STORAGE_SKILL_MAKER_API_KEY) ?? '').trim();
    } catch {
      return '';
    }
  });
  const [apiKeyInput, setApiKeyInput] = useState('');
  const [editingKey, setEditingKey] = useState(false);
  const [customModelId, setCustomModelId] = useState('');
  const [isRunning, setIsRunning] = useState(false);
  const [statusNote, setStatusNote] = useState<string>('');
  const [runError, setRunError] = useState<string | null>(null);
  const [runErrorDetail, setRunErrorDetail] = useState<SkillMakerErrorDetail | null>(null);
  const [storageWarning, setStorageWarning] = useState<string | null>(null);
  const [generatedSkill, setGeneratedSkill] = useState<SavedSkill | null>(null);
  const [previewSkill, setPreviewSkill] = useState<SavedSkill | null>(null);
  const [videoLogs, setVideoLogs] = useState<SkillMakerVideoLog[]>([]);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const apiKeyInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !isRunning) onClose();
    };
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [open, isRunning, onClose]);

  const handleSaveApiKey = () => {
    const trimmed = apiKeyInput.trim();
    if (!trimmed) return;
    try {
      window.localStorage.setItem(STORAGE_SKILL_MAKER_API_KEY, trimmed);
    } catch {
      // ignore storage quota failures
    }
    setApiKey(trimmed);
    setApiKeyInput('');
    setEditingKey(false);
    setRunError(null);
    setRunErrorDetail(null);
  };

  const handleRemoveApiKey = () => {
    try {
      window.localStorage.removeItem(STORAGE_SKILL_MAKER_API_KEY);
    } catch {
      // ignore
    }
    setApiKey('');
    setApiKeyInput('');
    setEditingKey(false);
  };

  const handleFilesSelected = (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;
    const additions: PickedFileItem[] = [];
    for (let i = 0; i < fileList.length; i += 1) {
      const f = fileList.item(i);
      if (!f) continue;
      additions.push({
        id: `${Date.now().toString(36)}-${i}-${Math.random().toString(36).slice(2, 7)}`,
        file: f,
      });
    }
    setPickedFiles((prev) => [...prev, ...additions]);
    setRunError(null);
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
    }
  };

  const handleRemoveFile = (id: string) => {
    setPickedFiles((prev) => prev.filter((item) => item.id !== id));
  };

  const emitTelemetry = useCallback(
    (snapshot: SkillMakerTelemetry) => {
      onTelemetryUpdate(snapshot);
    },
    [onTelemetryUpdate]
  );

  const handleMakeSkill = async () => {
    if (isRunning) return;

    const activeApiKey = apiKey.trim();
    if (!activeApiKey) {
      setEditingKey(true);
      setRunError('Save your Gemini API key above so videos upload directly from your browser to Google.');
      setRunErrorDetail(null);
      window.setTimeout(() => apiKeyInputRef.current?.focus(), 40);
      return;
    }

    const effectiveModelId = (selectedModel?.id || customModelId).trim();
    if (!effectiveModelId) {
      onOpenModelPicker();
      return;
    }
    if (pickedFiles.length === 0) {
      setRunError('Pick at least one reference video first.');
      setRunErrorDetail(null);
      return;
    }

    const runStart = Date.now();
    const runId = `sm-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const modelId = effectiveModelId;

    let currentLogs: SkillMakerVideoLog[] = pickedFiles.map(makeVideoLog);
    let currentTelemetry: SkillMakerTelemetry = {
      id: runId,
      startedAt: new Date().toISOString(),
      status: 'running',
      modelId,
      videos: currentLogs,
      mergeStatus: 'pending',
      errors: [],
      errorDetails: [],
    };

    const updateTelemetry = (
      updater: (prev: SkillMakerTelemetry) => SkillMakerTelemetry
    ) => {
      currentTelemetry = updater(currentTelemetry);
      setVideoLogs(currentTelemetry.videos);
      emitTelemetry(currentTelemetry);
    };

    const patchVideo = (videoId: string, patch: Partial<SkillMakerVideoLog>) => {
      currentLogs = currentLogs.map((v) =>
        v.id === videoId ? { ...v, ...patch } : v
      );
      updateTelemetry((prev) => ({
        ...prev,
        videos: currentLogs,
      }));
    };

    const pushError = (msg: string, detail?: SkillMakerErrorDetail) => {
      const safe = redactSecretText(msg, activeApiKey);
      updateTelemetry((prev) => ({
        ...prev,
        errors: prev.errors.includes(safe) ? prev.errors : [...prev.errors, safe],
        errorDetails: detail
          ? [...(prev.errorDetails ?? []), detail]
          : prev.errorDetails,
      }));
    };

    setIsRunning(true);
    setRunError(null);
    setRunErrorDetail(null);
    setStorageWarning(null);
    setGeneratedSkill(null);
    setPreviewSkill(null);
    setVideoLogs(currentLogs);
    emitTelemetry(currentTelemetry);

    const analyses: Array<{ fileName: string; durationSec: number; analysis: string }> = [];

    try {
      for (let i = 0; i < pickedFiles.length; i += 1) {
        const item = pickedFiles[i];
        const mimeType = resolveVideoMimeType(item.file);
        const label = `Video ${i + 1}/${pickedFiles.length} (${item.file.name})`;
        let currentVideoStep = 'upload';

        try {
          // 1. Upload video directly from browser to Google Files API and wait until ACTIVE
          setStatusNote(`${label}: uploading directly to Google…`);
          patchVideo(item.id, {
            uploadStatus: 'uploading',
            uploadMethod: 'ai.files.upload',
            uploadProgressPct: 0,
            uploadBytesSent: 0,
          });

          const uploadOutcome = await uploadVideoAndWaitActive({
            apiKey: activeApiKey,
            file: item.file,
            mimeType,
            onStatus: (st, fileState, uri, name, progress) => {
              patchVideo(item.id, {
                uploadStatus: st,
                fileState,
                uploadedFileUri: uri,
                uploadedFileName: name,
                uploadMethod: progress?.method,
                uploadProgressPct: progress?.pct,
                uploadBytesSent: progress?.bytesSent,
              });
              if (st === 'uploading') {
                if (progress?.method === 'resumable-fetch-8mb' && progress.pct !== undefined) {
                  setStatusNote(
                    `${label}: uploading in 8 MB chunks (${progress.pct}%)…`
                  );
                } else {
                  setStatusNote(`${label}: uploading directly to Google…`);
                }
              } else if (st === 'processing') {
                setStatusNote(`${label}: waiting for ACTIVE state (${fileState ?? 'PROCESSING'})…`);
              } else if (st === 'active') {
                setStatusNote(`${label}: uploaded & ACTIVE`);
              }
            },
          });

          const uploaded = uploadOutcome.file;

          patchVideo(item.id, {
            uploadStatus: 'active',
            uploadMethod: uploadOutcome.uploadMethod,
            uploadProgressPct: 100,
            uploadBytesSent: item.file.size,
            fileState: uploaded.state,
            uploadedFileUri: uploaded.uri,
            uploadedFileName: uploaded.name,
            mimeType: uploaded.mimeType,
          });

          // 2. Extract 6-frame 0.1s bursts in browser with canvas
          currentVideoStep = 'frame_extract';
          setStatusNote(`${label}: extracting timestamped frame bursts…`);
          patchVideo(item.id, { frameExtractStatus: 'extracting' });

          const extracted = await extractBurstFramesFromVideo(item.file, (msg) => {
            setStatusNote(`${label}: ${msg}`);
          });

          patchVideo(item.id, {
            frameExtractStatus: 'done',
            durationSec: extracted.durationSec,
            frameCount: extracted.frames.length,
            burstCount: extracted.burstCount,
            burstTimestamps: extracted.burstTimestamps,
          });

          // 3. Analyze video + extracted frames directly from browser to Google
          currentVideoStep = 'analyze';
          setStatusNote(
            `${label}: analyzing video + ${extracted.frames.length} frames with ${modelId}…`
          );
          patchVideo(item.id, { analysisStatus: 'running' });

          const analysisRes = await analyzeReferenceVideoClient({
            apiKey: activeApiKey,
            modelId,
            fileName: item.file.name,
            uploadedFile: uploaded,
            durationSec: extracted.durationSec,
            width: extracted.width,
            height: extracted.height,
            frames: extracted.frames,
            videoIndex: i,
            totalVideos: pickedFiles.length,
          });

          patchVideo(item.id, {
            analysisStatus: 'done',
            apiMethod: analysisRes.apiMethod,
            analysisOutput: analysisRes.text,
          });

          analyses.push({
            fileName: item.file.name,
            durationSec: extracted.durationSec,
            analysis: analysisRes.text,
          });
        } catch (videoErr) {
          const wrapped =
            videoErr instanceof SkillMakerRequestError
              ? toSkillMakerError(videoErr, currentVideoStep, '', activeApiKey)
              : toSkillMakerError(videoErr, currentVideoStep, '', activeApiKey);
          const msg = redactSecretText(wrapped.message, activeApiKey);
          const failedLog = currentLogs.find((v) => v.id === item.id);
          patchVideo(item.id, {
            uploadStatus:
              failedLog?.uploadStatus === 'active' ? 'active' : 'failed',
            frameExtractStatus:
              failedLog?.frameExtractStatus === 'done'
                ? 'done'
                : failedLog?.uploadStatus === 'active'
                  ? 'failed'
                  : 'pending',
            analysisStatus:
              failedLog?.frameExtractStatus === 'done' ? 'failed' : 'pending',
            error: msg,
            errorDetail: wrapped.detail,
          });
          pushError(`${label}: ${msg}`, wrapped.detail);
          throw wrapped;
        }
      }

      // 4. Merge analyses into one skill.md directly from browser to Google
      setStatusNote(
        analyses.length > 1
          ? `Merging ${analyses.length} analyses into one skill.md…`
          : 'Generating concrete skill.md…'
      );
      updateTelemetry((prev) => ({
        ...prev,
        mergeStatus: 'running',
      }));

      const merged = await mergeAnalysesIntoSkillMdClient({
        apiKey: activeApiKey,
        modelId,
        desiredName: skillNameInput.trim() || undefined,
        analyses,
      });

      const finalContent =
        merged.content.length > MAX_SKILL_CHARS
          ? merged.content.slice(0, MAX_SKILL_CHARS - 1).trim()
          : merged.content;

      const newSkill: SavedSkill = {
        id: `sk-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
        name: merged.skillName,
        content: finalContent,
        createdAt: new Date().toISOString(),
        modelId,
        sourceVideoNames: pickedFiles.map((p) => p.file.name),
        charCount: finalContent.length,
      };

      const saveResult = onSaveSkill(newSkill);

      if (!saveResult.ok) {
        const warning =
          saveResult.error ||
          'Browser storage is full. You can still preview and download skill.md.';
        setStorageWarning(warning);
        pushError(warning);
      }

      setGeneratedSkill(newSkill);
      setPreviewSkill(newSkill);
      setStatusNote('');

      updateTelemetry((prev) => ({
        ...prev,
        status: 'complete',
        mergeStatus: 'done',
        mergeApiMethod: merged.apiMethod,
        mergeOutput: finalContent,
        savedToStorage: saveResult.ok,
        storageError: saveResult.ok ? undefined : saveResult.error,
        finalSkillName: newSkill.name,
        finalCharCount: newSkill.charCount,
        durationMs: Date.now() - runStart,
      }));
    } catch (err) {
      const wrapped =
        err instanceof SkillMakerRequestError
          ? err
          : toSkillMakerError(err, 'skill_maker', '', activeApiKey);
      const msg = redactSecretText(wrapped.message, activeApiKey);
      setRunError(msg);
      setRunErrorDetail(wrapped.detail);
      setStatusNote('');
      updateTelemetry((prev) => ({
        ...prev,
        status: 'failed',
        mergeStatus: prev.mergeStatus === 'running' ? 'failed' : 'skipped',
        errors: prev.errors.includes(msg) ? prev.errors : [...prev.errors, msg],
        errorDetails: prev.errorDetails?.some(
          (d) =>
            d.step === wrapped.detail.step &&
            d.status === wrapped.detail.status &&
            d.url === wrapped.detail.url &&
            d.responseText === wrapped.detail.responseText
        )
          ? prev.errorDetails
          : [...(prev.errorDetails ?? []), wrapped.detail],
        durationMs: Date.now() - runStart,
      }));
    } finally {
      setIsRunning(false);
    }
  };

  const activePreview = previewSkill ?? generatedSkill;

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

            {/* Scrollable content */}
            <div className="flex-1 space-y-5 overflow-y-auto overscroll-contain px-4 py-4 sm:px-5">
              {/* Browser-only Gemini API key for direct Google upload & analysis */}
              <section className="space-y-2 rounded-xl border border-[#232730] bg-[#0E1014] p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 text-xs font-medium text-[#CBD0DA]">
                    <KeyRound className="h-3.5 w-3.5 text-[#E5A93C]" />
                    <span>Gemini API Key (Browser Only)</span>
                  </div>
                  {apiKey && !editingKey && (
                    <div className="flex items-center gap-1.5 text-xs">
                      <span className="font-mono text-[11px] text-emerald-300">
                        {redactSecretText(apiKey, apiKey)}
                      </span>
                      <button
                        type="button"
                        disabled={isRunning}
                        onClick={() => {
                          setApiKeyInput('');
                          setEditingKey(true);
                        }}
                        className="rounded-md border border-[#262B36] bg-[#171A20] px-2 py-1 text-[11px] text-[#CBD0DA] hover:bg-[#1E222B] disabled:opacity-40"
                      >
                        Change
                      </button>
                      <button
                        type="button"
                        disabled={isRunning}
                        onClick={handleRemoveApiKey}
                        className="rounded-md border border-[#262B36] bg-[#171A20] px-2 py-1 text-[11px] text-rose-300 hover:bg-[#1E222B] disabled:opacity-40"
                      >
                        Remove
                      </button>
                    </div>
                  )}
                </div>
                {(!apiKey || editingKey) && (
                  <div className="flex flex-wrap items-center gap-2">
                    <input
                      ref={apiKeyInputRef}
                      type="password"
                      value={apiKeyInput}
                      onChange={(e) => setApiKeyInput(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') handleSaveApiKey();
                      }}
                      disabled={isRunning}
                      autoComplete="off"
                      placeholder="Paste your Gemini API key (AIza...)"
                      className="h-9 min-w-[180px] flex-1 rounded-lg border border-[#232730] bg-[#0B0C0E] px-2.5 font-mono text-xs text-[#F2F3F5] placeholder-[#666D7A] focus-visible:border-[#E5A93C] focus-visible:outline-none"
                    />
                    <button
                      type="button"
                      disabled={isRunning || !apiKeyInput.trim()}
                      onClick={handleSaveApiKey}
                      className="min-h-[36px] rounded-lg bg-[#E5A93C] px-3 text-xs font-semibold text-[#0B0C0E] hover:bg-[#EEB854] disabled:bg-[#232730] disabled:text-[#666D7A]"
                    >
                      Save
                    </button>
                    {apiKey && (
                      <button
                        type="button"
                        onClick={() => {
                          setEditingKey(false);
                          setApiKeyInput('');
                        }}
                        className="min-h-[36px] rounded-lg border border-[#262B36] px-2.5 text-xs text-[#939AA8] hover:text-[#F2F3F5]"
                      >
                        Cancel
                      </button>
                    )}
                  </div>
                )}
                <p className="text-[11px] leading-relaxed text-[#7D8594]">
                  Stored only in browser localStorage. Video upload and analysis go directly from your browser to Google, never through our server.
                </p>
              </section>

              {/* Model selection prompt */}
              {!selectedModel && (
                <div className="space-y-2 rounded-xl border border-amber-500/35 bg-amber-950/20 px-3 py-2.5 text-xs text-amber-200">
                  <div className="flex flex-wrap items-center justify-between gap-2">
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
                  <input
                    type="text"
                    value={customModelId}
                    onChange={(e) => setCustomModelId(e.target.value)}
                    disabled={isRunning}
                    placeholder="Or enter model ID directly (e.g. gemini-2.5-pro)"
                    className="h-8 w-full rounded-lg border border-amber-500/30 bg-[#0B0C0E] px-2.5 font-mono text-[11px] text-[#F2F3F5] placeholder-[#7D8594] focus-visible:border-[#E5A93C] focus-visible:outline-none"
                  />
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
                      onClick={() => setPickedFiles([])}
                      className="inline-flex min-h-[42px] items-center rounded-xl px-3 text-xs text-[#8E95A2] transition-colors hover:bg-[#1A1E26] hover:text-[#CBD0DA]"
                    >
                      Clear ({pickedFiles.length})
                    </button>
                  )}
                </div>

                {/* Selected file list */}
                {pickedFiles.length > 0 && (
                  <ul className="divide-y divide-[#1A1D24] rounded-xl border border-[#1E222B] bg-[#0B0C0E]">
                    {pickedFiles.map((item) => {
                      const log = videoLogs.find((l) => l.id === item.id);
                      return (
                        <li
                          key={item.id}
                          className="flex items-center justify-between gap-3 px-3 py-2.5 text-xs"
                        >
                          <div className="flex min-w-0 items-center gap-2.5">
                            <Film className="h-4 w-4 shrink-0 text-[#E5A93C]" />
                            <div className="min-w-0">
                              <p className="truncate font-medium text-[#F2F3F5]">
                                {item.file.name}
                              </p>
                              <p className="font-mono text-[11px] text-[#7D8594] tabular-nums">
                                {formatBytes(item.file.size)}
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
                            {log && (
                              <span
                                className={`font-mono text-[10px] ${
                                  log.error
                                    ? 'text-rose-400'
                                    : log.analysisStatus === 'done'
                                      ? 'text-emerald-400'
                                      : 'text-[#E5A93C]'
                                }`}
                              >
                                {log.error
                                  ? 'error'
                                  : log.analysisStatus === 'done'
                                    ? 'done'
                                    : log.analysisStatus === 'running'
                                      ? 'analyzing'
                                      : log.frameExtractStatus === 'extracting'
                                        ? 'frames'
                                        : log.uploadStatus === 'processing'
                                          ? 'processing'
                                          : log.uploadStatus === 'uploading'
                                            ? log.uploadMethod === 'resumable-fetch-8mb' &&
                                              log.uploadProgressPct !== undefined
                                              ? `uploading ${log.uploadProgressPct}% (8MB)`
                                              : 'uploading'
                                            : log.uploadStatus === 'active'
                                              ? 'ACTIVE'
                                              : 'queued'}
                              </span>
                            )}
                            {!isRunning && (
                              <button
                                type="button"
                                onClick={() => handleRemoveFile(item.id)}
                                aria-label={`Remove ${item.file.name}`}
                                className="flex h-8 w-8 items-center justify-center rounded-lg text-[#7D8594] hover:bg-[#1C2028] hover:text-rose-300"
                              >
                                <X className="h-3.5 w-3.5" />
                              </button>
                            )}
                          </div>
                        </li>
                      );
                    })}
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

              {/* Run Error */}
              {runError && (
                <div className="space-y-2 rounded-xl border border-rose-500/35 bg-rose-950/25 p-3 text-xs text-rose-200">
                  <div className="flex items-center justify-between gap-2 font-semibold text-rose-300">
                    <div className="flex items-center gap-1.5">
                      <XCircle className="h-4 w-4 shrink-0" />
                      <span>Skill creation failed</span>
                    </div>
                    <button
                      type="button"
                      onClick={onOpenDevPanel}
                      className="rounded-md border border-rose-400/30 bg-rose-950/40 px-2 py-0.5 text-[11px] font-medium text-rose-200 hover:bg-rose-900/50"
                    >
                      Open Dev Logs
                    </button>
                  </div>
                  {runErrorDetail ? (
                    <dl className="space-y-1 font-mono text-[11px]">
                      <div>
                        <span className="text-rose-300/80">Step: </span>
                        <span>{runErrorDetail.step}</span>
                        {runErrorDetail.status !== undefined && (
                          <span> · HTTP {runErrorDetail.status}</span>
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

              {/* Storage Full Warning (Download still available) */}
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
