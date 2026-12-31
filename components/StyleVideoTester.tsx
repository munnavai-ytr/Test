'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import {
  ArrowUp,
  Code2,
  Cpu,
  KeyRound,
  SlidersHorizontal,
  Wand2,
  X,
} from 'lucide-react';
import {
  CANVAS_HEIGHT,
  CANVAS_WIDTH,
  LEMO_LICENSE_URL,
  LEMO_REPO_URL,
  MAX_RETRIES,
  STORAGE_API_KEY,
  STORAGE_MODEL_ID,
} from '@/lib/constants';
import { generateCanvasCodeClient } from '@/lib/code-client';
import { formatBytes, formatVideoFormat } from '@/lib/format';
import { listAllGeminiModels, maskApiKey } from '@/lib/gemini-client';
import { buildSandboxedSrcDoc, detectStaticIssues } from '@/lib/iframe-harness';
import { generateShotPlanClient } from '@/lib/plan-client';
import {
  deleteSavedSkill,
  loadSavedSkills,
  saveSkillToStorage,
  skillToStyleEntry,
} from '@/lib/skills-storage';
import type {
  ChatRunItem,
  FrameCheckResult,
  GeminiModelEntry,
  SavedSkill,
  SkillMakerTelemetry,
  StepKey,
  StepRecord,
  StyleCategoryGroup,
  StyleDocResponse,
  StyleEntry,
  StylesListResponse,
  VideoRecordResult,
} from '@/lib/types';
import ApiKeySheet from './ApiKeySheet';
import DevPanel from './DevPanel';
import ModelSheetModal from './ModelSheetModal';
import RunMessageCard from './RunMessageCard';
import SkillMakerModal from './SkillMakerModal';
import StyleSheetModal from './StyleSheetModal';

function createInitialSteps(): StepRecord[] {
  return [
    { key: 'style_list', label: 'Style list', status: 'pending' },
    { key: 'style_md', label: 'STYLE.md load', status: 'pending' },
    { key: 'plan', label: 'Plan', status: 'pending' },
    { key: 'code', label: 'Code', status: 'pending' },
    { key: 'check', label: 'Check', status: 'pending' },
    { key: 'retry', label: 'Retry', status: 'pending' },
    { key: 'record', label: 'Record', status: 'pending' },
  ];
}

function summarizeCheckFailure(result: FrameCheckResult): string {
  const lines: string[] = [];
  if (result.errors.length > 0) {
    lines.push('ERRORS:');
    for (const err of result.errors) lines.push(`- ${err}`);
  }
  if (result.staticIssues.length > 0) {
    lines.push('STATIC ANALYSIS:');
    for (const issue of result.staticIssues) lines.push(`- ${issue}`);
  }
  if (result.frames.length > 0) {
    lines.push('FRAME SAMPLES (10 points):');
    for (const f of result.frames) {
      lines.push(
        `- #${f.index + 1} t=${f.t.toFixed(2)}s | luma=${f.meanLuma} std=${f.stdDevLuma} alpha=${f.nonTransparentPct} diffPrev=${f.diffFromPrev} blank=${f.blank}${f.error ? ` err="${f.error}"` : ''}`
      );
    }
  }
  lines.push(
    `Canvas: ${result.canvasWidth}x${result.canvasHeight} (${result.contextType}), DUR=${result.dur}, READY=${result.readyReached}, maxDiff=${result.maxDiff}`
  );
  return lines.join('\n');
}

interface SandboxSession {
  key: string;
  srcDoc: string;
}

export default function StyleVideoTester() {
  const [script, setScript] = useState('');
  const [selectedStyle, setSelectedStyle] = useState<StyleEntry | null>(null);
  const [sheetOpen, setSheetOpen] = useState(false);
  const [modelSheetOpen, setModelSheetOpen] = useState(false);
  const [apiKeySheetOpen, setApiKeySheetOpen] = useState(false);
  const [skillMakerOpen, setSkillMakerOpen] = useState(false);
  const [devOpen, setDevOpen] = useState(false);
  const [focusSkillTabTrigger, setFocusSkillTabTrigger] = useState(0);
  const [savedSkills, setSavedSkills] = useState<SavedSkill[]>([]);
  const [skillMakerTelemetry, setSkillMakerTelemetry] =
    useState<SkillMakerTelemetry | null>(null);

  // BYOK state (stored exclusively in browser localStorage)
  const [apiKey, setApiKey] = useState('');
  const [models, setModels] = useState<GeminiModelEntry[]>([]);
  const [modelsLoading, setModelsLoading] = useState(false);
  const [modelsError, setModelsError] = useState<string | null>(null);
  const [selectedModelId, setSelectedModelId] = useState('');

  const [categories, setCategories] = useState<StyleCategoryGroup[]>([]);
  const [totalStyles, setTotalStyles] = useState(0);
  const [stylesLoading, setStylesLoading] = useState(false);
  const [stylesError, setStylesError] = useState<string | null>(null);
  const stylesCacheRef = useRef<StylesListResponse | null>(null);

  const [runs, setRuns] = useState<ChatRunItem[]>([]);
  const [activeRunId, setActiveRunId] = useState<string | null>(null);
  const [isGenerating, setIsGenerating] = useState(false);

  const [sandbox, setSandbox] = useState<SandboxSession | null>(null);
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const activeIframeKeyRef = useRef<string | null>(null);
  const checkResolverRef = useRef<((res: FrameCheckResult) => void) | null>(null);
  const recordResolverRef = useRef<{
    runId: string;
    iframeKey: string;
    resolve: (res: VideoRecordResult) => void;
    reject: (err: Error) => void;
    onStarted: (meta: {
      mimeType?: string;
      captureMode?: string;
      contextType?: string;
    }) => void;
    onProgress: (meta: {
      pct: number;
      currentTime: number;
      dur: number;
      framesDrawn: number;
      fps: number;
      mimeType?: string;
      captureMode?: string;
    }) => void;
    clearTimers: () => void;
  } | null>(null);

  const chatEndRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const blobUrlsRef = useRef<string[]>([]);

  const fetchModelsForKey = useCallback(async (key: string) => {
    const trimmed = key.trim();
    if (!trimmed) {
      setModels([]);
      setModelsError(null);
      setSelectedModelId('');
      return;
    }

    setModelsLoading(true);
    setModelsError(null);

    try {
      const list = await listAllGeminiModels(trimmed);
      setModels(list);

      let storedModel = '';
      try {
        storedModel = window.localStorage.getItem(STORAGE_MODEL_ID) ?? '';
      } catch {
        storedModel = '';
      }

      setSelectedModelId((prev) => {
        const candidate = prev || storedModel;
        if (candidate && list.some((m) => m.id === candidate)) {
          return candidate;
        }
        try {
          window.localStorage.removeItem(STORAGE_MODEL_ID);
        } catch {
          // ignore
        }
        return '';
      });
    } catch (err) {
      const msg =
        err instanceof Error
          ? maskApiKey(err.message, trimmed)
          : 'Failed to load models. Check the API Key button.';
      setModels([]);
      setModelsError(msg);
      setSelectedModelId('');
    } finally {
      setModelsLoading(false);
    }
  }, []);

  // Hydrate API key & selected model from localStorage on mount
  useEffect(() => {
    let cancelled = false;
    const timer = window.setTimeout(() => {
      if (cancelled) return;
      let savedKey = '';
      let savedModel = '';
      try {
        savedKey = window.localStorage.getItem(STORAGE_API_KEY) ?? '';
        savedModel = window.localStorage.getItem(STORAGE_MODEL_ID) ?? '';
      } catch {
        savedKey = '';
        savedModel = '';
      }

      if (savedModel) {
        setSelectedModelId(savedModel);
      }
      setSavedSkills(loadSavedSkills());
      if (savedKey.trim()) {
        const clean = savedKey.trim();
        setApiKey(clean);
        void fetchModelsForKey(clean);
      }
    }, 0);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [fetchModelsForKey]);

  const mySkillEntries = useMemo(
    () => savedSkills.map(skillToStyleEntry),
    [savedSkills]
  );

  const handleSaveSkill = useCallback((skill: SavedSkill) => {
    const result = saveSkillToStorage(skill);
    setSavedSkills(result.skills);
    if (!result.ok) {
      return { ok: false, error: result.error };
    }
    return { ok: true };
  }, []);

  const handleDeleteSkill = useCallback((id: string) => {
    const result = deleteSavedSkill(id);
    if (result.ok) {
      setSavedSkills(result.skills);
      setSelectedStyle((prev) =>
        prev?.isCustomSkill && prev.skillId === id ? null : prev
      );
    }
  }, []);

  const handleUseSkill = useCallback((skill: SavedSkill) => {
    setSelectedStyle(skillToStyleEntry(skill));
  }, []);

  const handleSaveApiKey = useCallback(
    (newKey: string) => {
      const trimmed = newKey.trim();
      try {
        window.localStorage.setItem(STORAGE_API_KEY, trimmed);
      } catch {
        // ignore storage quota errors
      }
      setApiKey(trimmed);
      setSelectedModelId('');
      try {
        window.localStorage.removeItem(STORAGE_MODEL_ID);
      } catch {
        // ignore
      }
      void fetchModelsForKey(trimmed);
    },
    [fetchModelsForKey]
  );

  const handleRemoveApiKey = useCallback(() => {
    try {
      window.localStorage.removeItem(STORAGE_API_KEY);
      window.localStorage.removeItem(STORAGE_MODEL_ID);
    } catch {
      // ignore
    }
    setApiKey('');
    setModels([]);
    setModelsError(null);
    setSelectedModelId('');
  }, []);

  const handleSelectModel = useCallback((model: GeminiModelEntry) => {
    setSelectedModelId(model.id);
    try {
      window.localStorage.setItem(STORAGE_MODEL_ID, model.id);
    } catch {
      // ignore
    }
  }, []);

  // Cleanup blob URLs and any active recording timers/streams on unmount
  useEffect(() => {
    const urls = blobUrlsRef.current;
    const iframeElRef = iframeRef;
    return () => {
      if (recordResolverRef.current) {
        recordResolverRef.current.clearTimers();
        recordResolverRef.current = null;
      }
      const win = iframeElRef.current?.contentWindow;
      if (win && activeIframeKeyRef.current) {
        try {
          win.postMessage(
            { __svt_cmd: true, runId: activeIframeKeyRef.current, command: 'STOP' },
            '*'
          );
        } catch {
          // ignore cleanup errors
        }
      }
      for (const u of urls) {
        URL.revokeObjectURL(u);
      }
    };
  }, []);

  // Auto-scroll chat feed when new runs appear
  useEffect(() => {
    chatEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [runs.length]);

  const updateRun = useCallback(
    (runId: string, updater: (run: ChatRunItem) => ChatRunItem) => {
      setRuns((prev) => prev.map((r) => (r.id === runId ? updater(r) : r)));
    },
    []
  );

  const updateStep = useCallback(
    (runId: string, key: StepKey, patch: Partial<StepRecord>) => {
      updateRun(runId, (run) => ({
        ...run,
        steps: run.steps.map((s) => (s.key === key ? { ...s, ...patch } : s)),
      }));
    },
    [updateRun]
  );

  const appendDevError = useCallback(
    (runId: string, errMessage: string, keyForMask?: string) => {
      const safeMsg = maskApiKey(errMessage, keyForMask);
      updateRun(runId, (run) => ({
        ...run,
        dev: {
          ...run.dev,
          errors: run.dev.errors.includes(safeMsg)
            ? run.dev.errors
            : [...run.dev.errors, safeMsg],
        },
      }));
    },
    [updateRun]
  );

  // Global postMessage listener for sandboxed iframe verification + MediaRecorder
  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (!iframeRef.current || event.source !== iframeRef.current.contentWindow) {
        return;
      }
      const data = event.data as {
        __svt?: boolean;
        runId?: string;
        type?: string;
        payload?: Record<string, unknown>;
      };
      if (!data || data.__svt !== true || data.runId !== activeIframeKeyRef.current) {
        return;
      }

      if (data.type === 'CHECK_RESULT' && checkResolverRef.current) {
        const resolver = checkResolverRef.current;
        checkResolverRef.current = null;
        resolver(data.payload as unknown as FrameCheckResult);
        return;
      }

      if (data.type === 'RECORD_STARTED' && recordResolverRef.current) {
        const rec = recordResolverRef.current;
        if (rec.iframeKey !== data.runId) return;
        const p = data.payload ?? {};
        rec.onStarted({
          mimeType: typeof p.mimeType === 'string' ? p.mimeType : undefined,
          captureMode: typeof p.captureMode === 'string' ? p.captureMode : undefined,
          contextType: typeof p.contextType === 'string' ? p.contextType : undefined,
        });
        return;
      }

      if (data.type === 'RECORD_PROGRESS' && recordResolverRef.current) {
        const rec = recordResolverRef.current;
        if (rec.iframeKey !== data.runId) return;
        const p = data.payload ?? {};
        const pct = Number(p.pct) || 0;
        const currentTime = Number(p.currentTime) || 0;
        const dur = Number(p.dur) || 0;
        const framesDrawn = Number(p.framesDrawn) || 0;
        const fps = Number(p.fps) || 0;
        rec.onProgress({
          pct,
          currentTime,
          dur,
          framesDrawn,
          fps,
          mimeType: typeof p.mimeType === 'string' ? p.mimeType : undefined,
          captureMode: typeof p.captureMode === 'string' ? p.captureMode : undefined,
        });
        updateRun(rec.runId, (run) => ({
          ...run,
          recordProgress: {
            pct,
            currentTime,
            dur,
            fps,
          },
        }));
        return;
      }

      if (data.type === 'RECORD_DONE' && recordResolverRef.current) {
        const rec = recordResolverRef.current;
        if (rec.iframeKey !== data.runId) return;
        recordResolverRef.current = null;
        rec.clearTimers();
        const p = data.payload ?? {};
        const fallbackMime =
          typeof p.mimeType === 'string' && p.mimeType ? p.mimeType : 'video/webm';
        const blob =
          p.blob instanceof Blob
            ? p.blob
            : p.buffer instanceof ArrayBuffer
              ? new Blob([p.buffer], { type: fallbackMime })
              : null;
        if (!blob || blob.size === 0) {
          rec.reject(new Error('Recorded video blob was empty or missing (0 bytes).'));
          return;
        }
        const mimeType =
          typeof p.mimeType === 'string' && p.mimeType
            ? p.mimeType
            : blob.type || 'video/webm';
        const blobUrl = URL.createObjectURL(blob);
        blobUrlsRef.current.push(blobUrl);
        rec.resolve({
          blobUrl,
          mimeType,
          formatLabel: formatVideoFormat(mimeType),
          sizeBytes: typeof p.sizeBytes === 'number' ? p.sizeBytes : blob.size,
          durationSec: Number(p.durationSec) || 0,
          framesDrawn: Number(p.framesDrawn) || 0,
          recordingFps: Number(p.recordingFps) || 0,
          wallTimeMs: Number(p.wallTimeMs) || 0,
        });
        return;
      }

      if (data.type === 'RECORD_ERROR' && recordResolverRef.current) {
        const rec = recordResolverRef.current;
        if (rec.iframeKey !== data.runId) return;
        recordResolverRef.current = null;
        rec.clearTimers();
        const msg =
          typeof data.payload?.error === 'string'
            ? data.payload.error
            : 'Recording failed inside sandboxed iframe.';
        rec.reject(new Error(msg));
      }
    };

    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [updateRun]);

  const loadStyles = useCallback(async (forceRefresh = false): Promise<StylesListResponse> => {
    if (!forceRefresh && stylesCacheRef.current) {
      return stylesCacheRef.current;
    }
    setStylesLoading(true);
    setStylesError(null);
    try {
      const res = await fetch(forceRefresh ? '/api/styles?refresh=1' : '/api/styles');
      const data = (await res.json()) as StylesListResponse & { error?: string };
      if (!res.ok) {
        throw new Error(data.error || `Style list request failed (${res.status}).`);
      }
      stylesCacheRef.current = data;
      setCategories(data.categories);
      setTotalStyles(data.totalCount);
      return data;
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to load styles.';
      setStylesError(msg);
      throw err;
    } finally {
      setStylesLoading(false);
    }
  }, []);

  const handleOpenSheet = () => {
    setSheetOpen(true);
    if (!stylesCacheRef.current && !stylesLoading) {
      void loadStyles(false).catch(() => {});
    }
  };

  const handleOpenModelSheet = () => {
    setModelSheetOpen(true);
    if (apiKey && models.length === 0 && !modelsLoading) {
      void fetchModelsForKey(apiKey);
    }
  };

  const runFrameCheckInIframe = useCallback(
    (iframeKey: string, html: string): Promise<FrameCheckResult> => {
      return new Promise((resolve) => {
        const staticIssues = detectStaticIssues(html);
        const srcDoc = buildSandboxedSrcDoc(html, iframeKey, staticIssues);
        activeIframeKeyRef.current = iframeKey;

        const timeout = window.setTimeout(() => {
          if (checkResolverRef.current) {
            checkResolverRef.current = null;
            resolve({
              ok: false,
              errors: [
                'Frame check timed out after 30 seconds waiting for sandboxed iframe.',
              ],
              warnings: [],
              staticIssues,
              canvasWidth: 0,
              canvasHeight: 0,
              contextType: 'none',
              dur: 0,
              readyReached: false,
              frames: [],
              blankCount: 0,
              maxDiff: 0,
              durationMs: 30000,
            });
          }
        }, 30000);

        checkResolverRef.current = (result) => {
          window.clearTimeout(timeout);
          resolve(result);
        };

        setSandbox({ key: iframeKey, srcDoc });
      });
    },
    []
  );

  const recordVideoInIframe = useCallback(
    (
      iframeKey: string,
      runId: string,
      expectedDurSec: number
    ): Promise<VideoRecordResult> => {
      return new Promise((resolve, reject) => {
        const win = iframeRef.current?.contentWindow;
        if (!win) {
          reject(
            new Error('Sandboxed iframe window is not available for recording.')
          );
          return;
        }

        let settled = false;
        let started = false;
        let lastPct = 0;
        let lastTime = 0;
        let framesDrawn = 0;
        let lastFps = 0;
        let mimeType = 'unknown';
        let captureMode = 'unknown';
        let contextType = 'unknown';
        let sawBackground = typeof document !== 'undefined' ? document.hidden : false;

        let startupTimer = 0;
        let stallTimer = 0;
        let hardCapTimer = 0;

        const STARTUP_TIMEOUT_MS = 15_000;
        const STALL_TIMEOUT_MS = 20_000;
        const FINALIZE_GRACE_MS = 18_000;
        // Adaptive upper safety cap: enough headroom for slow mobile devices without hanging forever
        const hardCapMs = Math.min(
          180_000,
          Math.max(45_000, Math.round(expectedDurSec * 3 * 1000 + 30_000))
        );

        const onVisibilityChange = () => {
          if (typeof document !== 'undefined' && document.hidden) {
            sawBackground = true;
          }
        };
        if (typeof document !== 'undefined') {
          document.addEventListener('visibilitychange', onVisibilityChange);
        }

        const clearTimers = () => {
          if (startupTimer) {
            window.clearTimeout(startupTimer);
            startupTimer = 0;
          }
          if (stallTimer) {
            window.clearTimeout(stallTimer);
            stallTimer = 0;
          }
          if (hardCapTimer) {
            window.clearTimeout(hardCapTimer);
            hardCapTimer = 0;
          }
          if (typeof document !== 'undefined') {
            document.removeEventListener('visibilitychange', onVisibilityChange);
          }
        };

        const sendStopSafe = () => {
          try {
            iframeRef.current?.contentWindow?.postMessage(
              { __svt_cmd: true, runId: iframeKey, command: 'STOP' },
              '*'
            );
          } catch {
            // ignore
          }
        };

        const buildDiagSuffix = () => {
          const parts = [
            `progress=${lastPct}%`,
            `t=${lastTime.toFixed(1)}/${expectedDurSec.toFixed(1)}s`,
            `frames=${framesDrawn}`,
            `fps=${lastFps.toFixed(1)}`,
            `mime=${mimeType}`,
            `mode=${captureMode}`,
            `ctx=${contextType}`,
          ];
          if (sawBackground) parts.push('tabBackgrounded=true');
          return ` [${parts.join(', ')}]`;
        };

        const failWithTimeout = (reason: string) => {
          if (settled) return;
          settled = true;
          if (recordResolverRef.current?.iframeKey === iframeKey) {
            recordResolverRef.current = null;
          }
          clearTimers();
          sendStopSafe();
          reject(new Error(`${reason}${buildDiagSuffix()}`));
        };

        const resetStallTimer = (delayMs: number) => {
          if (settled) return;
          if (stallTimer) {
            window.clearTimeout(stallTimer);
          }
          stallTimer = window.setTimeout(() => {
            if (!started) {
              failWithTimeout('Recording did not start inside the sandboxed iframe.');
            } else if (lastPct >= 100) {
              failWithTimeout(
                `Recording reached 100% but final video encoding stalled for ${Math.round(delayMs / 1000)}s.`
              );
            } else {
              failWithTimeout(
                `Recording stalled with no progress for ${Math.round(delayMs / 1000)}s.`
              );
            }
          }, delayMs);
        };

        startupTimer = window.setTimeout(() => {
          if (!started) {
            failWithTimeout(
              'Iframe communication failed: recording did not acknowledge start within 15s.'
            );
          }
        }, STARTUP_TIMEOUT_MS);

        hardCapTimer = window.setTimeout(() => {
          failWithTimeout(
            `Recording exceeded maximum safety timeout (${Math.round(hardCapMs / 1000)}s).`
          );
        }, hardCapMs);

        recordResolverRef.current = {
          runId,
          iframeKey,
          clearTimers,
          onStarted: (meta) => {
            if (settled) return;
            started = true;
            if (startupTimer) {
              window.clearTimeout(startupTimer);
              startupTimer = 0;
            }
            if (meta.mimeType) mimeType = meta.mimeType;
            if (meta.captureMode) captureMode = meta.captureMode;
            if (meta.contextType) contextType = meta.contextType;
            resetStallTimer(STALL_TIMEOUT_MS);
          },
          onProgress: (meta) => {
            if (settled) return;
            if (!started) {
              started = true;
              if (startupTimer) {
                window.clearTimeout(startupTimer);
                startupTimer = 0;
              }
            }
            lastPct = meta.pct;
            lastTime = meta.currentTime;
            framesDrawn = meta.framesDrawn;
            lastFps = meta.fps;
            if (meta.mimeType) mimeType = meta.mimeType;
            if (meta.captureMode) captureMode = meta.captureMode;
            resetStallTimer(meta.pct >= 100 ? FINALIZE_GRACE_MS : STALL_TIMEOUT_MS);
          },
          resolve: (res) => {
            if (settled) return;
            settled = true;
            clearTimers();
            resolve(res);
          },
          reject: (err) => {
            if (settled) return;
            settled = true;
            clearTimers();
            reject(err);
          },
        };

        try {
          win.postMessage({ __svt_cmd: true, runId: iframeKey, command: 'RECORD' }, '*');
        } catch (err) {
          failWithTimeout(
            `Failed to send RECORD command to sandboxed iframe: ${
              err instanceof Error ? err.message : String(err)
            }`
          );
        }
      });
    },
    []
  );

  const selectedModel = models.find((m) => m.id === selectedModelId) ?? null;

  const handleSend = async () => {
    if (isGenerating) return;

    // Without a key, Send opens the API Key sheet
    if (!apiKey) {
      setApiKeySheetOpen(true);
      return;
    }

    const trimmedScript = script.trim();
    if (!trimmedScript || !selectedStyle || !selectedModel) return;

    const currentKey = apiKey;
    const modelId = selectedModel.id;
    const runId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const style = selectedStyle;

    const newRun: ChatRunItem = {
      id: runId,
      createdAt: new Date().toISOString(),
      script: trimmedScript,
      style,
      status: 'running',
      steps: createInitialSteps(),
      dev: {
        modelId,
        retries: [],
        errors: [],
      },
    };

    setRuns((prev) => [...prev, newRun]);
    setActiveRunId(runId);
    setScript('');
    setIsGenerating(true);

    if (textareaRef.current) {
      textareaRef.current.style.height = 'auto';
    }

    try {
      let styleMdContent = '';

      if (style.isCustomSkill) {
        // Use saved skill.md directly in place of STYLE.md
        updateStep(runId, 'style_list', {
          status: 'skipped',
          detail: 'My Skills',
        });
        const docStart = performance.now();
        updateStep(runId, 'style_md', { status: 'running' });
        const matchedSkill = savedSkills.find((s) => s.id === style.skillId);
        if (!matchedSkill) {
          const msg = `Saved skill "${style.nameEn}" could not be found in localStorage.`;
          updateStep(runId, 'style_md', {
            status: 'fail',
            durationMs: Math.round(performance.now() - docStart),
            error: msg,
          });
          appendDevError(runId, msg, currentKey);
          throw new Error(msg);
        }
        styleMdContent = matchedSkill.content;
        const sizeBytes = new Blob([styleMdContent]).size;
        updateRun(runId, (r) => ({
          ...r,
          dev: {
            ...r.dev,
            styleFileName: `${matchedSkill.name} (skill.md)`,
            styleFileSizeBytes: sizeBytes,
            styleSourceUrl: 'localStorage',
            styleCached: true,
          },
        }));
        updateStep(runId, 'style_md', {
          status: 'pass',
          durationMs: Math.round(performance.now() - docStart),
          detail: `skill.md · ${formatBytes(sizeBytes)} · local`,
        });
      } else {
        // 1. Style list (server route)
        const listStart = performance.now();
        updateStep(runId, 'style_list', { status: 'running' });
        const listData = await loadStyles(false);
        updateStep(runId, 'style_list', {
          status: 'pass',
          durationMs: Math.round(performance.now() - listStart),
          detail: `${listData.totalCount} styles${listData.cached ? ' · cached' : ''}`,
        });

        // 2. STYLE.md load (server route)
        const docStart = performance.now();
        updateStep(runId, 'style_md', { status: 'running' });
        const docRes = await fetch(`/api/styles/${encodeURIComponent(style.folder)}`);
        const docData = (await docRes.json()) as StyleDocResponse & { error?: string };
        if (!docRes.ok) {
          const msg =
            docData.error || `Failed to load ${style.folder}/STYLE.md (${docRes.status}).`;
          updateStep(runId, 'style_md', {
            status: 'fail',
            durationMs: Math.round(performance.now() - docStart),
            error: msg,
          });
          appendDevError(runId, msg, currentKey);
          throw new Error(msg);
        }
        styleMdContent = docData.content;
        updateRun(runId, (r) => ({
          ...r,
          dev: {
            ...r.dev,
            styleFileName: docData.fileName,
            styleFileSizeBytes: docData.sizeBytes,
            styleSourceUrl: docData.sourceUrl,
            styleCached: docData.cached,
          },
        }));
        updateStep(runId, 'style_md', {
          status: 'pass',
          durationMs: Math.round(performance.now() - docStart),
          detail: `${formatBytes(docData.sizeBytes)}${docData.cached ? ' · cached' : ''}`,
        });
      }

      // 3. Plan (direct browser call with BYOK key)
      updateStep(runId, 'plan', { status: 'running' });
      const planResult = await generateShotPlanClient({
        apiKey: currentKey,
        modelId,
        script: trimmedScript,
        style: {
          nameEn: style.nameEn,
          folder: style.folder,
          category: style.category,
        },
        styleMd: styleMdContent,
      });

      updateRun(runId, (r) => ({
        ...r,
        dev: {
          ...r.dev,
          modelId: planResult.model,
          planApiMethod: planResult.data?.apiMethod,
          planSystemInstruction: planResult.systemInstruction,
          planPromptSent: planResult.promptSent,
          planRawResponse: planResult.rawResponse,
          plan: planResult.data?.plan,
        },
      }));

      if (!planResult.ok || !planResult.data?.plan) {
        const msg = maskApiKey(
          planResult.error || 'Plan generation failed.',
          currentKey
        );
        updateStep(runId, 'plan', {
          status: 'fail',
          durationMs: planResult.durationMs,
          error: msg,
        });
        appendDevError(runId, msg, currentKey);
        throw new Error(msg);
      }

      const plan = planResult.data.plan;
      updateStep(runId, 'plan', {
        status: 'pass',
        durationMs: planResult.durationMs,
        detail: `${plan.shots.length} shots · ${plan.totalDurationSec.toFixed(1)}s${plan.uses3D ? ' · 3D' : ''}`,
      });

      // 4. Code (direct browser call with BYOK key)
      updateStep(runId, 'code', { status: 'running' });
      const codeResult = await generateCanvasCodeClient({
        apiKey: currentKey,
        modelId,
        script: trimmedScript,
        style: {
          nameEn: style.nameEn,
          folder: style.folder,
          category: style.category,
        },
        styleMd: styleMdContent,
        plan,
      });

      updateRun(runId, (r) => ({
        ...r,
        dev: {
          ...r.dev,
          codeApiMethod: codeResult.data?.apiMethod,
          codeSystemInstruction: codeResult.systemInstruction,
          codePromptSent: codeResult.promptSent,
          codeRawResponse: codeResult.rawResponse,
          latestCode: codeResult.data?.html,
        },
      }));

      if (!codeResult.ok || !codeResult.data?.html) {
        const msg = maskApiKey(
          codeResult.error || 'Code generation failed.',
          currentKey
        );
        updateStep(runId, 'code', {
          status: 'fail',
          durationMs: codeResult.durationMs,
          error: msg,
        });
        appendDevError(runId, msg, currentKey);
        throw new Error(msg);
      }

      let currentHtml = codeResult.data.html;
      updateStep(runId, 'code', {
        status: 'pass',
        durationMs: codeResult.durationMs,
        detail: formatBytes(new Blob([currentHtml]).size),
      });

      // 5. Check + Retry loop (max 2 retries)
      let currentAttempt = 0;
      let lastCheck: FrameCheckResult | null = null;
      let finalIframeKey = `${runId}-a0`;

      updateStep(runId, 'check', { status: 'running', detail: '10 frames' });
      lastCheck = await runFrameCheckInIframe(finalIframeKey, currentHtml);
      updateRun(runId, (r) => ({
        ...r,
        dev: {
          ...r.dev,
          checkResult: lastCheck ?? undefined,
        },
      }));

      if (lastCheck.ok) {
        updateStep(runId, 'check', {
          status: 'pass',
          durationMs: lastCheck.durationMs,
          detail: `10/10 ok · Δ ${lastCheck.maxDiff.toFixed(1)}`,
        });
        updateStep(runId, 'retry', { status: 'skipped', detail: 'not needed' });
      } else {
        const initialFailMsg = maskApiKey(lastCheck.errors.join(' | '), currentKey);
        updateStep(runId, 'check', {
          status: 'fail',
          durationMs: lastCheck.durationMs,
          detail: `${lastCheck.errors.length} issue(s)`,
          error: initialFailMsg,
        });
        appendDevError(runId, `Check (initial): ${initialFailMsg}`, currentKey);

        const retryStart = performance.now();
        while (!lastCheck.ok && currentAttempt < MAX_RETRIES) {
          currentAttempt += 1;
          const failureSummary = summarizeCheckFailure(lastCheck);

          updateStep(runId, 'retry', {
            status: 'running',
            detail: `attempt ${currentAttempt}/${MAX_RETRIES}`,
          });

          const retryResult = await generateCanvasCodeClient({
            apiKey: currentKey,
            modelId,
            script: trimmedScript,
            style: {
              nameEn: style.nameEn,
              folder: style.folder,
              category: style.category,
            },
            styleMd: styleMdContent,
            plan,
            isRetry: true,
            previousCode: currentHtml,
            failureReport: failureSummary,
          });

          if (!retryResult.ok || !retryResult.data?.html) {
            const retryErr = maskApiKey(
              retryResult.error || `Retry ${currentAttempt} code generation failed.`,
              currentKey
            );
            updateRun(runId, (r) => ({
              ...r,
              dev: {
                ...r.dev,
                retries: [
                  ...r.dev.retries,
                  {
                    attempt: currentAttempt,
                    failureSummary,
                    promptSent: retryResult.promptSent,
                    systemInstruction: retryResult.systemInstruction,
                    rawResponse: retryResult.rawResponse,
                    codeDurationMs: retryResult.durationMs,
                    error: retryErr,
                  },
                ],
              },
            }));
            appendDevError(runId, `Retry ${currentAttempt}: ${retryErr}`, currentKey);
            updateStep(runId, 'retry', {
              status: 'fail',
              durationMs: Math.round(performance.now() - retryStart),
              error: retryErr,
            });
            throw new Error(retryErr);
          }

          currentHtml = retryResult.data.html;
          finalIframeKey = `${runId}-a${currentAttempt}`;
          const retryCheck = await runFrameCheckInIframe(finalIframeKey, currentHtml);
          lastCheck = retryCheck;

          updateRun(runId, (r) => ({
            ...r,
            dev: {
              ...r.dev,
              codeApiMethod: retryResult.data?.apiMethod ?? r.dev.codeApiMethod,
              latestCode: currentHtml,
              checkResult: retryCheck,
              retries: [
                ...r.dev.retries,
                {
                  attempt: currentAttempt,
                  failureSummary,
                  promptSent: retryResult.promptSent,
                  systemInstruction: retryResult.systemInstruction,
                  rawResponse: retryResult.rawResponse,
                  code: retryResult.data?.html,
                  codeDurationMs: retryResult.durationMs,
                  apiMethod: retryResult.data?.apiMethod,
                  checkResult: retryCheck,
                  checkDurationMs: retryCheck.durationMs,
                },
              ],
            },
          }));

          if (!retryCheck.ok) {
            appendDevError(
              runId,
              `Check (retry ${currentAttempt}): ${retryCheck.errors.join(' | ')}`,
              currentKey
            );
          }
        }

        if (lastCheck.ok) {
          updateStep(runId, 'retry', {
            status: 'pass',
            durationMs: Math.round(performance.now() - retryStart),
            detail: `fixed on attempt ${currentAttempt}`,
          });
        } else {
          const finalErr = maskApiKey(
            lastCheck.errors.join('\n') || 'Verification failed after maximum retries.',
            currentKey
          );
          updateStep(runId, 'retry', {
            status: 'fail',
            durationMs: Math.round(performance.now() - retryStart),
            detail: `failed after ${currentAttempt} retries`,
            error: finalErr,
          });
          throw new Error(finalErr);
        }
      }

      // 6. Record inside verified sandboxed iframe
      const recordStart = performance.now();
      updateStep(runId, 'record', { status: 'running', detail: 'recording canvas' });
      const video = await recordVideoInIframe(
        finalIframeKey,
        runId,
        lastCheck.dur || plan.totalDurationSec
      );
      updateStep(runId, 'record', {
        status: 'pass',
        durationMs: Math.round(performance.now() - recordStart),
        detail: `${video.formatLabel} · ${video.recordingFps.toFixed(1)} fps`,
      });

      updateRun(runId, (r) => ({
        ...r,
        status: 'complete',
        recordProgress: undefined,
        video,
        dev: {
          ...r.dev,
          video,
        },
      }));
    } catch (err) {
      const msg = maskApiKey(
        err instanceof Error ? err.message : String(err),
        currentKey
      );
      appendDevError(runId, msg, currentKey);
      updateRun(runId, (r) => ({
        ...r,
        status: 'failed',
        recordProgress: undefined,
        error: msg,
      }));
    } finally {
      if (recordResolverRef.current) {
        recordResolverRef.current.clearTimers();
        recordResolverRef.current = null;
      }
      if (iframeRef.current?.contentWindow && activeIframeKeyRef.current) {
        try {
          iframeRef.current.contentWindow.postMessage(
            { __svt_cmd: true, runId: activeIframeKeyRef.current, command: 'STOP' },
            '*'
          );
        } catch {
          // ignore
        }
      }
      setIsGenerating(false);
      activeIframeKeyRef.current = null;
      checkResolverRef.current = null;
      setSandbox(null);
    }
  };

  const activeRun =
    runs.find((r) => r.id === activeRunId) ?? runs[runs.length - 1] ?? null;

  // Without a key, Send remains clickable so it opens the API Key sheet.
  // With a key saved, Send stays disabled until a model, style, and script are set.
  const canSend = !isGenerating && (!apiKey || (script.trim().length > 0 && Boolean(selectedStyle) && Boolean(selectedModel)));

  const handleTextareaChange = (val: string) => {
    setScript(val);
    const el = textareaRef.current;
    if (el) {
      el.style.height = 'auto';
      el.style.height = `${Math.min(128, el.scrollHeight)}px`;
    }
  };

  return (
    <div className="relative h-dvh w-full overflow-hidden bg-[#0B0C0E] text-[#F2F3F5]">
      {/* Actively composited sandboxed iframe tucked behind the opaque app shell so mobile browsers do not throttle rAF or cull canvas rendering (allow-scripts ONLY, never allow-same-origin) */}
      {sandbox && (
        <iframe
          ref={iframeRef}
          key={sandbox.key}
          title="Canvas video sandbox"
          sandbox="allow-scripts"
          srcDoc={sandbox.srcDoc}
          width={CANVAS_WIDTH}
          height={CANVAS_HEIGHT}
          aria-hidden="true"
          tabIndex={-1}
          style={{
            position: 'fixed',
            left: 0,
            top: 0,
            width: `${CANVAS_WIDTH}px`,
            height: `${CANVAS_HEIGHT}px`,
            border: 0,
            opacity: 1,
            pointerEvents: 'none',
            zIndex: 0,
            contain: 'strict',
          }}
        />
      )}

      {/* Main opaque app shell layered above the sandbox iframe */}
      <div className="relative z-10 flex h-full w-full overflow-hidden bg-[#0B0C0E]">
      {/* Main chat column */}
      <div className="flex min-w-0 flex-1 flex-col">
        {/* Header (single compact row, <= 52px) */}
        <header className="flex h-[52px] shrink-0 items-center justify-between gap-2 border-b border-[#1D2028] bg-[#0B0C0E]/95 px-4 backdrop-blur-sm sm:px-6">
          <h1 className="truncate font-display text-base font-semibold tracking-tight text-[#F2F3F5]">
            Style Video Tester
          </h1>
          <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
            <button
              type="button"
              onClick={() => setSkillMakerOpen(true)}
              className="inline-flex min-h-[38px] items-center gap-1.5 rounded-lg border border-[#232730] bg-[#121418] px-2.5 text-xs font-medium text-[#CBD0DA] transition-colors hover:bg-[#171A20] hover:text-[#F2F3F5] whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#E5A93C]"
            >
              <Wand2 className="h-3.5 w-3.5 text-[#E5A93C]" />
              <span>Skill Maker</span>
            </button>
            <button
              type="button"
              onClick={() => setApiKeySheetOpen(true)}
              className={`inline-flex min-h-[38px] items-center gap-1.5 rounded-lg border px-2.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#E5A93C] ${
                apiKey
                  ? 'border-[#232730] bg-[#121418] text-[#CBD0DA] hover:bg-[#171A20] hover:text-[#F2F3F5]'
                  : 'border-[#E5A93C]/45 bg-[#E5A93C]/10 text-[#E5A93C] hover:bg-[#E5A93C]/20'
              }`}
            >
              <KeyRound className={`h-3.5 w-3.5 ${apiKey ? 'text-[#E5A93C]' : ''}`} />
              <span>API Key</span>
            </button>
            <button
              type="button"
              onClick={() => setDevOpen((prev) => !prev)}
              aria-pressed={devOpen}
              className={`inline-flex min-h-[38px] items-center gap-1.5 rounded-lg border px-2.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#E5A93C] ${
                devOpen
                  ? 'border-[#E5A93C]/50 bg-[#E5A93C]/12 text-[#E5A93C]'
                  : 'border-[#232730] bg-[#121418] text-[#CBD0DA] hover:bg-[#171A20] hover:text-[#F2F3F5]'
              }`}
            >
              <Code2 className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">Developer</span>
            </button>
          </div>
        </header>

        {/* Chat feed */}
        <main className="flex-1 overflow-y-auto px-4 py-6 sm:px-6">
          <div className="mx-auto flex w-full max-w-3xl flex-col gap-8">
            {runs.length === 0 ? (
              <div className="flex flex-col items-center justify-center py-24 text-center">
                <p className="font-display text-xl font-semibold tracking-tight text-[#F2F3F5] text-balance">
                  Test a video style from any script.
                </p>
                <p className="mt-2 max-w-md text-sm leading-relaxed text-[#8E95A2]">
                  Paste a short script in Bengali or English, select a Lemo-Opuscar style below, and watch each generation step through canvas verification and recording.
                </p>
              </div>
            ) : (
              runs.map((run) => (
                <RunMessageCard
                  key={run.id}
                  run={run}
                  isInspected={devOpen && activeRun?.id === run.id}
                  onInspect={() => {
                    setActiveRunId(run.id);
                    setDevOpen(true);
                  }}
                />
              ))
            )}
            <div ref={chatEndRef} />
          </div>
        </main>

        {/* Bottom composer + footer credit */}
        <footer className="shrink-0 border-t border-[#1D2028] bg-[#0B0C0E] px-3 pt-2.5 pb-[max(0.625rem,env(safe-area-inset-bottom))] sm:px-6">
          <div className="mx-auto w-full max-w-3xl space-y-2">
            {/* Selected style chip */}
            {selectedStyle && (
              <div className="flex items-center">
                <span className="inline-flex max-w-full items-center gap-1.5 rounded-full border border-[#E5A93C]/40 bg-[#E5A93C]/10 py-1 pl-3 pr-1.5 text-xs font-medium text-[#F2D18E]">
                  <span className="truncate">{selectedStyle.nameEn}</span>
                  <button
                    type="button"
                    onClick={() => setSelectedStyle(null)}
                    aria-label="Remove selected style"
                    className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-[#E5A93C] transition-colors hover:bg-[#E5A93C]/20"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </span>
              </div>
            )}

            {/* Controls row: Style & Model pickers beside script input */}
            <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={handleOpenSheet}
                  disabled={isGenerating}
                  className="inline-flex min-h-[44px] shrink-0 items-center gap-1.5 rounded-xl border border-[#252A34] bg-[#121418] px-3 text-xs font-medium text-[#E6E8EC] transition-colors hover:bg-[#191D25] disabled:opacity-50 whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#E5A93C]"
                >
                  <SlidersHorizontal className="h-3.5 w-3.5 text-[#E5A93C]" />
                  <span>Select Style</span>
                </button>

                <button
                  type="button"
                  onClick={handleOpenModelSheet}
                  disabled={isGenerating}
                  title={selectedModel ? `${selectedModel.displayName} (${selectedModel.id})` : 'Select Model'}
                  className="inline-flex min-h-[44px] max-w-[200px] min-w-0 items-center gap-1.5 rounded-xl border border-[#252A34] bg-[#121418] px-3 text-xs font-medium text-[#E6E8EC] transition-colors hover:bg-[#191D25] disabled:opacity-50 whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#E5A93C]"
                >
                  <Cpu className="h-3.5 w-3.5 shrink-0 text-[#E5A93C]" />
                  <span className="truncate">
                    {modelsLoading
                      ? 'Loading…'
                      : selectedModel
                        ? selectedModel.displayName
                        : 'Select Model'}
                  </span>
                </button>
              </div>

              <div className="flex min-w-0 flex-1 items-end gap-2">
                <textarea
                  ref={textareaRef}
                  rows={1}
                  value={script}
                  onChange={(e) => handleTextareaChange(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.shiftKey && canSend) {
                      e.preventDefault();
                      void handleSend();
                    }
                  }}
                  placeholder="Write a script (বাংলা or English)…"
                  className="min-h-[44px] max-h-32 flex-1 resize-none rounded-xl border border-[#252A34] bg-[#121418] px-3.5 py-2.5 text-sm leading-snug text-[#F2F3F5] placeholder-[#666D7A] font-bengali-aware focus-visible:border-[#E5A93C] focus-visible:outline-none"
                />

                <button
                  type="button"
                  onClick={() => void handleSend()}
                  disabled={!canSend}
                  aria-label="Send"
                  className="inline-flex h-[44px] w-[44px] shrink-0 items-center justify-center rounded-xl bg-[#E5A93C] text-[#0B0C0E] transition-colors hover:bg-[#EEB854] disabled:cursor-not-allowed disabled:bg-[#232730] disabled:text-[#666D7A] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#E5A93C] focus-visible:ring-offset-2 focus-visible:ring-offset-[#0B0C0E]"
                >
                  <ArrowUp className="h-4 w-4 stroke-[2.5]" />
                </button>
              </div>
            </div>

            {/* Required footer credit */}
            <p className="text-center text-[11px] text-[#666D7A]">
              Styles:{' '}
              <a
                href={LEMO_REPO_URL}
                target="_blank"
                rel="noopener noreferrer"
                className="text-[#8E95A2] underline decoration-[#3A404D] underline-offset-2 transition-colors hover:text-[#CBD0DA]"
              >
                Lemo-Opuscar
              </a>{' '}
              by Lemomo (LemoLab),{' '}
              <a
                href={LEMO_LICENSE_URL}
                target="_blank"
                rel="noopener noreferrer"
                className="text-[#8E95A2] underline decoration-[#3A404D] underline-offset-2 transition-colors hover:text-[#CBD0DA]"
              >
                CC BY-NC 4.0
              </a>
            </p>
          </div>
        </footer>
      </div>

      {/* Desktop side-by-side Developer Panel */}
      <AnimatePresence initial={false}>
        {devOpen && (
          <motion.div
            initial={{ width: 0, opacity: 0 }}
            animate={{ width: 440, opacity: 1 }}
            exit={{ width: 0, opacity: 0 }}
            transition={{ duration: 0.22, ease: [0.16, 1, 0.3, 1] }}
            className="hidden h-full shrink-0 overflow-hidden lg:block"
          >
            <div className="h-full w-[440px]">
              <DevPanel
                run={activeRun}
                skillMakerTelemetry={skillMakerTelemetry}
                focusSkillTabTrigger={focusSkillTabTrigger}
                onClose={() => setDevOpen(false)}
              />
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Mobile Developer Panel drawer */}
      <AnimatePresence>
        {devOpen && (
          <div className="fixed inset-0 z-40 flex justify-end lg:hidden">
            <motion.button
              type="button"
              aria-label="Close Developer Option"
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              onClick={() => setDevOpen(false)}
              className="absolute inset-0 bg-black/65"
            />
            <motion.div
              initial={{ x: '100%' }}
              animate={{ x: 0 }}
              exit={{ x: '100%' }}
              transition={{ duration: 0.22, ease: [0.16, 1, 0.3, 1] }}
              className="relative z-10 h-full w-full max-w-md"
            >
              <DevPanel
                run={activeRun}
                skillMakerTelemetry={skillMakerTelemetry}
                focusSkillTabTrigger={focusSkillTabTrigger}
                onClose={() => setDevOpen(false)}
              />
            </motion.div>
          </div>
        )}
      </AnimatePresence>

      {/* Skill Maker modal (rendered before key/model sheets so they open above it) */}
      <SkillMakerModal
        open={skillMakerOpen}
        onClose={() => setSkillMakerOpen(false)}
        apiKey={apiKey}
        selectedModel={selectedModel}
        savedSkills={savedSkills}
        onSaveSkill={handleSaveSkill}
        onDeleteSkill={handleDeleteSkill}
        onUseSkill={handleUseSkill}
        onOpenApiKey={() => setApiKeySheetOpen(true)}
        onOpenModelPicker={handleOpenModelSheet}
        onTelemetryUpdate={setSkillMakerTelemetry}
        onOpenDevPanel={() => {
          setSkillMakerOpen(false);
          setDevOpen(true);
          setFocusSkillTabTrigger((prev) => prev + 1);
        }}
      />

      {/* API Key mobile sheet */}
      <ApiKeySheet
        open={apiKeySheetOpen}
        onClose={() => setApiKeySheetOpen(false)}
        savedKey={apiKey}
        onSaveKey={handleSaveApiKey}
        onRemoveKey={handleRemoveApiKey}
      />

      {/* Searchable Model Picker sheet */}
      <ModelSheetModal
        open={modelSheetOpen}
        onClose={() => setModelSheetOpen(false)}
        onSelect={handleSelectModel}
        selectedModelId={selectedModelId}
        models={models}
        loading={modelsLoading}
        error={modelsError}
        hasApiKey={Boolean(apiKey)}
        onRetry={() => void fetchModelsForKey(apiKey)}
        onOpenApiKey={() => setApiKeySheetOpen(true)}
      />

      {/* Select Style searchable bottom sheet */}
      <StyleSheetModal
        open={sheetOpen}
        onClose={() => setSheetOpen(false)}
        onSelect={(s) => setSelectedStyle(s)}
        selectedFolder={selectedStyle?.folder}
        mySkills={mySkillEntries}
        categories={categories}
        totalCount={totalStyles}
        loading={stylesLoading}
        error={stylesError}
        onRetry={() => void loadStyles(true).catch(() => {})}
      />
      </div>
    </div>
  );
}
