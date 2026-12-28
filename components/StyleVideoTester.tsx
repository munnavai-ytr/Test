'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import {
  ArrowUp,
  Code2,
  SlidersHorizontal,
  X,
} from 'lucide-react';
import {
  CANVAS_HEIGHT,
  CANVAS_WIDTH,
  GEMINI_MODEL_ID,
  LEMO_LICENSE_URL,
  LEMO_REPO_URL,
  MAX_RETRIES,
} from '@/lib/constants';
import { formatBytes, formatVideoFormat } from '@/lib/format';
import { buildSandboxedSrcDoc, detectStaticIssues } from '@/lib/iframe-harness';
import type {
  ChatRunItem,
  CodeApiResponse,
  FrameCheckResult,
  PlanApiResponse,
  StepKey,
  StepRecord,
  StyleCategoryGroup,
  StyleDocResponse,
  StyleEntry,
  StylesListResponse,
  VideoRecordResult,
} from '@/lib/types';
import DevPanel from './DevPanel';
import RunMessageCard from './RunMessageCard';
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
  lines.push(`Canvas: ${result.canvasWidth}x${result.canvasHeight} (${result.contextType}), DUR=${result.dur}, READY=${result.readyReached}, maxDiff=${result.maxDiff}`);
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
  const [devOpen, setDevOpen] = useState(false);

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
    resolve: (res: VideoRecordResult) => void;
    reject: (err: Error) => void;
    runId: string;
  } | null>(null);

  const chatEndRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const blobUrlsRef = useRef<string[]>([]);

  // Cleanup blob URLs on unmount
  useEffect(() => {
    const urls = blobUrlsRef.current;
    return () => {
      for (const u of urls) {
        URL.revokeObjectURL(u);
      }
    };
  }, []);

  // Auto-scroll chat feed when new runs or status updates happen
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
    (
      runId: string,
      key: StepKey,
      patch: Partial<StepRecord>
    ) => {
      updateRun(runId, (run) => ({
        ...run,
        steps: run.steps.map((s) => (s.key === key ? { ...s, ...patch } : s)),
      }));
    },
    [updateRun]
  );

  const appendDevError = useCallback(
    (runId: string, errMessage: string) => {
      updateRun(runId, (run) => ({
        ...run,
        dev: {
          ...run.dev,
          errors: run.dev.errors.includes(errMessage)
            ? run.dev.errors
            : [...run.dev.errors, errMessage],
        },
      }));
    },
    [updateRun]
  );

  // Global postMessage listener for sandboxed iframe verification + MediaRecorder
  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      // Strictly accept messages only from our sandboxed iframe instance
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

      if (data.type === 'RECORD_PROGRESS' && recordResolverRef.current) {
        const { runId } = recordResolverRef.current;
        const p = data.payload ?? {};
        updateRun(runId, (run) => ({
          ...run,
          recordProgress: {
            pct: Number(p.pct) || 0,
            currentTime: Number(p.currentTime) || 0,
            dur: Number(p.dur) || 0,
            fps: Number(p.fps) || 0,
          },
        }));
        return;
      }

      if (data.type === 'RECORD_DONE' && recordResolverRef.current) {
        const rec = recordResolverRef.current;
        recordResolverRef.current = null;
        const p = data.payload ?? {};
        const blob = p.blob instanceof Blob ? p.blob : null;
        if (!blob || blob.size === 0) {
          rec.reject(new Error('Recorded video blob was empty or missing.'));
          return;
        }
        const mimeType = typeof p.mimeType === 'string' ? p.mimeType : blob.type || 'video/webm';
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
        recordResolverRef.current = null;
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
              errors: ['Frame check timed out after 30 seconds waiting for sandboxed iframe.'],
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
    (iframeKey: string, runId: string, expectedDurSec: number): Promise<VideoRecordResult> => {
      return new Promise((resolve, reject) => {
        const win = iframeRef.current?.contentWindow;
        if (!win) {
          reject(new Error('Sandboxed iframe window is not available for recording.'));
          return;
        }

        const timeoutMs = Math.max(25000, (expectedDurSec + 20) * 1000);
        const timer = window.setTimeout(() => {
          if (recordResolverRef.current) {
            recordResolverRef.current = null;
            reject(new Error(`Recording timed out after ${Math.round(timeoutMs / 1000)}s.`));
          }
        }, timeoutMs);

        recordResolverRef.current = {
          runId,
          resolve: (res) => {
            window.clearTimeout(timer);
            resolve(res);
          },
          reject: (err) => {
            window.clearTimeout(timer);
            reject(err);
          },
        };

        win.postMessage({ __svt_cmd: true, runId: iframeKey, command: 'RECORD' }, '*');
      });
    },
    []
  );

  const handleSend = async () => {
    const trimmedScript = script.trim();
    if (!trimmedScript || !selectedStyle || isGenerating) return;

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
        modelId: GEMINI_MODEL_ID,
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
      // 1. Style list
      const listStart = performance.now();
      updateStep(runId, 'style_list', { status: 'running' });
      const listData = await loadStyles(false);
      updateStep(runId, 'style_list', {
        status: 'pass',
        durationMs: Math.round(performance.now() - listStart),
        detail: `${listData.totalCount} styles${listData.cached ? ' · cached' : ''}`,
      });

      // 2. STYLE.md load
      const docStart = performance.now();
      updateStep(runId, 'style_md', { status: 'running' });
      const docRes = await fetch(`/api/styles/${encodeURIComponent(style.folder)}`);
      const docData = (await docRes.json()) as StyleDocResponse & { error?: string };
      if (!docRes.ok) {
        const msg = docData.error || `Failed to load ${style.folder}/STYLE.md (${docRes.status}).`;
        updateStep(runId, 'style_md', {
          status: 'fail',
          durationMs: Math.round(performance.now() - docStart),
          error: msg,
        });
        appendDevError(runId, msg);
        throw new Error(msg);
      }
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

      // 3. Plan
      const planStart = performance.now();
      updateStep(runId, 'plan', { status: 'running' });
      const planRes = await fetch('/api/plan', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          script: trimmedScript,
          style: {
            nameEn: style.nameEn,
            folder: style.folder,
            category: style.category,
          },
          styleMd: docData.content,
        }),
      });
      const planData = (await planRes.json()) as Partial<PlanApiResponse> & {
        error?: string;
      };
      updateRun(runId, (r) => ({
        ...r,
        dev: {
          ...r.dev,
          modelId: planData.model ?? GEMINI_MODEL_ID,
          planSystemInstruction: planData.systemInstruction,
          planPromptSent: planData.promptSent,
          planRawResponse: planData.rawResponse,
          plan: planData.plan,
        },
      }));
      if (!planRes.ok || !planData.plan) {
        const msg = planData.error || `Plan generation failed (${planRes.status}).`;
        updateStep(runId, 'plan', {
          status: 'fail',
          durationMs: Math.round(performance.now() - planStart),
          error: msg,
        });
        appendDevError(runId, msg);
        throw new Error(msg);
      }
      updateStep(runId, 'plan', {
        status: 'pass',
        durationMs: planData.durationMs ?? Math.round(performance.now() - planStart),
        detail: `${planData.plan.shots.length} shots · ${planData.plan.totalDurationSec.toFixed(1)}s${planData.plan.uses3D ? ' · 3D' : ''}`,
      });

      // 4. Code (initial)
      const codeStart = performance.now();
      updateStep(runId, 'code', { status: 'running' });
      const codeRes = await fetch('/api/code', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          script: trimmedScript,
          style: {
            nameEn: style.nameEn,
            folder: style.folder,
            category: style.category,
          },
          styleMd: docData.content,
          plan: planData.plan,
        }),
      });
      const codeData = (await codeRes.json()) as Partial<CodeApiResponse> & {
        error?: string;
      };
      updateRun(runId, (r) => ({
        ...r,
        dev: {
          ...r.dev,
          codeSystemInstruction: codeData.systemInstruction,
          codePromptSent: codeData.promptSent,
          codeRawResponse: codeData.rawResponse,
          latestCode: codeData.html,
        },
      }));
      if (!codeRes.ok || !codeData.html) {
        const msg = codeData.error || `Code generation failed (${codeRes.status}).`;
        updateStep(runId, 'code', {
          status: 'fail',
          durationMs: Math.round(performance.now() - codeStart),
          error: msg,
        });
        appendDevError(runId, msg);
        throw new Error(msg);
      }
      updateStep(runId, 'code', {
        status: 'pass',
        durationMs: codeData.durationMs ?? Math.round(performance.now() - codeStart),
        detail: formatBytes(new Blob([codeData.html]).size),
      });

      // 5. Check + Retry loop (max 2 retries)
      let currentHtml = codeData.html;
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
        const initialFailMsg = lastCheck.errors.join(' | ');
        updateStep(runId, 'check', {
          status: 'fail',
          durationMs: lastCheck.durationMs,
          detail: `${lastCheck.errors.length} issue(s)`,
          error: initialFailMsg,
        });
        appendDevError(runId, `Check (initial): ${initialFailMsg}`);

        const retryStart = performance.now();
        while (!lastCheck.ok && currentAttempt < MAX_RETRIES) {
          currentAttempt += 1;
          const failureSummary = summarizeCheckFailure(lastCheck);

          updateStep(runId, 'retry', {
            status: 'running',
            detail: `attempt ${currentAttempt}/${MAX_RETRIES}`,
          });

          const retryCodeStart = performance.now();
          const retryRes = await fetch('/api/code', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              script: trimmedScript,
              style: {
                nameEn: style.nameEn,
                folder: style.folder,
                category: style.category,
              },
              styleMd: docData.content,
              plan: planData.plan,
              isRetry: true,
              previousCode: currentHtml,
              failureReport: failureSummary,
            }),
          });
          const retryData = (await retryRes.json()) as Partial<CodeApiResponse> & {
            error?: string;
          };
          const retryCodeDur = retryData.durationMs ?? Math.round(performance.now() - retryCodeStart);

          if (!retryRes.ok || !retryData.html) {
            const retryErr = retryData.error || `Retry ${currentAttempt} code generation failed.`;
            updateRun(runId, (r) => ({
              ...r,
              dev: {
                ...r.dev,
                retries: [
                  ...r.dev.retries,
                  {
                    attempt: currentAttempt,
                    failureSummary,
                    promptSent: retryData.promptSent,
                    systemInstruction: retryData.systemInstruction,
                    rawResponse: retryData.rawResponse,
                    codeDurationMs: retryCodeDur,
                    error: retryErr,
                  },
                ],
              },
            }));
            appendDevError(runId, `Retry ${currentAttempt}: ${retryErr}`);
            updateStep(runId, 'retry', {
              status: 'fail',
              durationMs: Math.round(performance.now() - retryStart),
              error: retryErr,
            });
            throw new Error(retryErr);
          }

          currentHtml = retryData.html;
          finalIframeKey = `${runId}-a${currentAttempt}`;
          const retryCheck = await runFrameCheckInIframe(finalIframeKey, currentHtml);
          lastCheck = retryCheck;

          updateRun(runId, (r) => ({
            ...r,
            dev: {
              ...r.dev,
              latestCode: currentHtml,
              checkResult: retryCheck,
              retries: [
                ...r.dev.retries,
                {
                  attempt: currentAttempt,
                  failureSummary,
                  promptSent: retryData.promptSent,
                  systemInstruction: retryData.systemInstruction,
                  rawResponse: retryData.rawResponse,
                  code: retryData.html,
                  codeDurationMs: retryCodeDur,
                  checkResult: retryCheck,
                  checkDurationMs: retryCheck.durationMs,
                },
              ],
            },
          }));

          if (!retryCheck.ok) {
            appendDevError(
              runId,
              `Check (retry ${currentAttempt}): ${retryCheck.errors.join(' | ')}`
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
          const finalErr = lastCheck.errors.join('\n') || 'Verification failed after maximum retries.';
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
        lastCheck.dur || planData.plan.totalDurationSec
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
      const msg = err instanceof Error ? err.message : String(err);
      appendDevError(runId, msg);
      updateRun(runId, (r) => ({
        ...r,
        status: 'failed',
        recordProgress: undefined,
        error: msg,
      }));
    } finally {
      setIsGenerating(false);
      // Unmount sandbox iframe once run finishes to free GPU/canvas memory
      activeIframeKeyRef.current = null;
      checkResolverRef.current = null;
      recordResolverRef.current = null;
      setSandbox(null);
    }
  };

  const activeRun =
    runs.find((r) => r.id === activeRunId) ?? runs[runs.length - 1] ?? null;

  const canSend = script.trim().length > 0 && Boolean(selectedStyle) && !isGenerating;

  const handleTextareaChange = (val: string) => {
    setScript(val);
    const el = textareaRef.current;
    if (el) {
      el.style.height = 'auto';
      el.style.height = `${Math.min(128, el.scrollHeight)}px`;
    }
  };

  return (
    <div className="flex h-dvh w-full overflow-hidden bg-[#0B0C0E] text-[#F2F3F5]">
      {/* Hidden offscreen sandboxed iframe for verification + MediaRecorder */}
      {sandbox && (
        <iframe
          ref={iframeRef}
          key={sandbox.key}
          title="Canvas video sandbox"
          sandbox="allow-scripts"
          srcDoc={sandbox.srcDoc}
          width={CANVAS_WIDTH}
          height={CANVAS_HEIGHT}
          style={{
            position: 'fixed',
            left: '-9999px',
            top: 0,
            width: `${CANVAS_WIDTH}px`,
            height: `${CANVAS_HEIGHT}px`,
            border: 0,
            opacity: 0,
            pointerEvents: 'none',
          }}
        />
      )}

      {/* Main chat column */}
      <div className="flex min-w-0 flex-1 flex-col">
        {/* Header (single compact row, <= 52px) */}
        <header className="flex h-[52px] shrink-0 items-center justify-between gap-4 border-b border-[#1D2028] bg-[#0B0C0E]/95 px-4 backdrop-blur-sm sm:px-6">
          <h1 className="font-display text-base font-semibold tracking-tight text-[#F2F3F5] whitespace-nowrap shrink-0">
            Style Video Tester
          </h1>
          <button
            type="button"
            onClick={() => setDevOpen((prev) => !prev)}
            aria-pressed={devOpen}
            className={`inline-flex min-h-[38px] items-center gap-2 rounded-lg border px-3 text-xs font-medium transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#E5A93C] ${
              devOpen
                ? 'border-[#E5A93C]/50 bg-[#E5A93C]/12 text-[#E5A93C]'
                : 'border-[#232730] bg-[#121418] text-[#CBD0DA] hover:bg-[#171A20] hover:text-[#F2F3F5]'
            }`}
          >
            <Code2 className="h-3.5 w-3.5" />
            <span>Developer</span>
          </button>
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

            {/* Input controls */}
            <div className="flex items-end gap-2">
              <button
                type="button"
                onClick={handleOpenSheet}
                disabled={isGenerating}
                className="inline-flex min-h-[44px] shrink-0 items-center gap-1.5 rounded-xl border border-[#252A34] bg-[#121418] px-3 text-xs font-medium text-[#E6E8EC] transition-colors hover:bg-[#191D25] disabled:opacity-50 whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#E5A93C]"
              >
                <SlidersHorizontal className="h-3.5 w-3.5 text-[#E5A93C]" />
                <span>Select Style</span>
              </button>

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
              <DevPanel run={activeRun} onClose={() => setDevOpen(false)} />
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
              <DevPanel run={activeRun} onClose={() => setDevOpen(false)} />
            </motion.div>
          </div>
        )}
      </AnimatePresence>

      {/* Select Style searchable bottom sheet */}
      <StyleSheetModal
        open={sheetOpen}
        onClose={() => setSheetOpen(false)}
        onSelect={(s) => setSelectedStyle(s)}
        selectedFolder={selectedStyle?.folder}
        categories={categories}
        totalCount={totalStyles}
        loading={stylesLoading}
        error={stylesError}
        onRetry={() => void loadStyles(true).catch(() => {})}
      />
    </div>
  );
}
