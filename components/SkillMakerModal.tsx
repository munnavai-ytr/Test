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
import { MAX_SKILL_CHARS } from '@/lib/constants';
import { formatBytes } from '@/lib/format';
import { maskApiKey } from '@/lib/gemini-client';
import {
  analyzeReferenceVideoClient,
  mergeAnalysesIntoSkillMdClient,
  resolveVideoMimeType,
  uploadVideoAndWaitActive,
} from '@/lib/skill-maker-client';
import { downloadSkillMarkdown } from '@/lib/skills-storage';
import { extractBurstFramesFromVideo } from '@/lib/video-frames';
import type {
  GeminiModelEntry,
  SavedSkill,
  SkillMakerTelemetry,
  SkillMakerVideoLog,
} from '@/lib/types';

interface SkillMakerModalProps {
  open: boolean;
  onClose: () => void;
  apiKey: string;
  selectedModel: GeminiModelEntry | null;
  savedSkills: SavedSkill[];
  onSaveSkill: (skill: SavedSkill) => { ok: boolean; error?: string };
  onDeleteSkill: (id: string) => void;
  onUseSkill: (skill: SavedSkill) => void;
  onOpenApiKey: () => void;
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
  apiKey,
  selectedModel,
  savedSkills,
  onSaveSkill,
  onDeleteSkill,
  onUseSkill,
  onOpenApiKey,
  onOpenModelPicker,
  onTelemetryUpdate,
  onOpenDevPanel,
}: SkillMakerModalProps) {
  const [pickedFiles, setPickedFiles] = useState<PickedFileItem[]>([]);
  const [skillNameInput, setSkillNameInput] = useState('');
  const [isRunning, setIsRunning] = useState(false);
  const [statusNote, setStatusNote] = useState<string>('');
  const [runError, setRunError] = useState<string | null>(null);
  const [storageWarning, setStorageWarning] = useState<string | null>(null);
  const [generatedSkill, setGeneratedSkill] = useState<SavedSkill | null>(null);
  const [previewSkill, setPreviewSkill] = useState<SavedSkill | null>(null);
  const [videoLogs, setVideoLogs] = useState<SkillMakerVideoLog[]>([]);

  const fileInputRef = useRef<HTMLInputElement>(null);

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

    if (!apiKey.trim()) {
      onOpenApiKey();
      return;
    }
    if (!selectedModel) {
      onOpenModelPicker();
      return;
    }
    if (pickedFiles.length === 0) {
      setRunError('Pick at least one reference video first.');
      return;
    }

    const runStart = Date.now();
    const runId = `sm-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const modelId = selectedModel.id;
    const currentKey = apiKey.trim();

    let currentLogs: SkillMakerVideoLog[] = pickedFiles.map(makeVideoLog);
    let currentTelemetry: SkillMakerTelemetry = {
      id: runId,
      startedAt: new Date().toISOString(),
      status: 'running',
      modelId,
      videos: currentLogs,
      mergeStatus: 'pending',
      errors: [],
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

    const pushError = (msg: string) => {
      const safe = maskApiKey(msg, currentKey);
      updateTelemetry((prev) => ({
        ...prev,
        errors: prev.errors.includes(safe) ? prev.errors : [...prev.errors, safe],
      }));
    };

    setIsRunning(true);
    setRunError(null);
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

        try {
          // 1. Upload video to Gemini Files API and wait until ACTIVE
          setStatusNote(`${label}: uploading to Gemini…`);
          patchVideo(item.id, { uploadStatus: 'uploading' });

          const uploaded = await uploadVideoAndWaitActive({
            apiKey: currentKey,
            file: item.file,
            mimeType,
            onStatus: (st, fileState, uri, name) => {
              patchVideo(item.id, {
                uploadStatus: st,
                fileState,
                uploadedFileUri: uri,
                uploadedFileName: name,
              });
              if (st === 'processing') {
                setStatusNote(`${label}: waiting for ACTIVE state (${fileState ?? 'PROCESSING'})…`);
              } else if (st === 'active') {
                setStatusNote(`${label}: uploaded & ACTIVE`);
              }
            },
          });

          patchVideo(item.id, {
            uploadStatus: 'active',
            fileState: uploaded.state,
            uploadedFileUri: uploaded.uri,
            uploadedFileName: uploaded.name,
            mimeType: uploaded.mimeType,
          });

          // 2. Extract 6-frame 0.1s bursts in browser with canvas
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

          // 3. Analyze video + extracted frames separately
          setStatusNote(
            `${label}: analyzing video + ${extracted.frames.length} frames with ${modelId}…`
          );
          patchVideo(item.id, { analysisStatus: 'running' });

          const analysisRes = await analyzeReferenceVideoClient({
            apiKey: currentKey,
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
          const msg = maskApiKey(
            videoErr instanceof Error ? videoErr.message : String(videoErr),
            currentKey
          );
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
          });
          pushError(`${label}: ${msg}`);
          throw new Error(`${label} failed: ${msg}`);
        }
      }

      // 4. Merge analyses into one skill.md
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
        apiKey: currentKey,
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
      const msg = maskApiKey(
        err instanceof Error ? err.message : String(err),
        currentKey
      );
      setRunError(msg);
      setStatusNote('');
      updateTelemetry((prev) => ({
        ...prev,
        status: 'failed',
        mergeStatus: prev.mergeStatus === 'running' ? 'failed' : 'skipped',
        errors: prev.errors.includes(msg) ? prev.errors : [...prev.errors, msg],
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
                  <code className="font-mono text-[#CBD0DA]">skill.md</code> in your browser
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
              {/* API key / Model warning row */}
              {(!apiKey || !selectedModel) && (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-500/35 bg-amber-950/20 px-3 py-2.5 text-xs text-amber-200">
                  <span>
                    {!apiKey
                      ? 'Save your Gemini API key first (calls run directly from this browser).'
                      : 'Select a Gemini model to analyze your videos.'}
                  </span>
                  <div className="flex items-center gap-2">
                    {!apiKey ? (
                      <button
                        type="button"
                        onClick={onOpenApiKey}
                        className="inline-flex min-h-[32px] items-center gap-1.5 rounded-lg border border-[#E5A93C]/50 bg-[#E5A93C]/15 px-2.5 font-medium text-[#F5C563]"
                      >
                        <KeyRound className="h-3.5 w-3.5" />
                        <span>API Key</span>
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={onOpenModelPicker}
                        className="inline-flex min-h-[32px] items-center gap-1.5 rounded-lg border border-[#E5A93C]/50 bg-[#E5A93C]/15 px-2.5 font-medium text-[#F5C563]"
                      >
                        <Cpu className="h-3.5 w-3.5" />
                        <span>Select Model</span>
                      </button>
                    )}
                  </div>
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
                                            ? 'uploading'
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
                <div className="rounded-xl border border-rose-500/35 bg-rose-950/25 p-3 text-xs text-rose-200">
                  <div className="flex items-center gap-1.5 font-semibold text-rose-300">
                    <XCircle className="h-4 w-4 shrink-0" />
                    <span>Skill creation failed</span>
                  </div>
                  <pre className="mt-1.5 whitespace-pre-wrap break-words font-mono text-[11px]">
                    {runError}
                  </pre>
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
