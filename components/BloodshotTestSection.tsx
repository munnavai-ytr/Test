'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Loader2,
  Minus,
  Play,
  RotateCcw,
  Square,
  XCircle,
} from 'lucide-react';
import { formatBytes, formatDurationMs } from '@/lib/format';
import type {
  BloodshotStepKey,
  BloodshotStepStatus,
  BloodshotStreamEvent,
  BloodshotVideoMeta,
} from '@/lib/bloodshot-runner';

interface StepViewState {
  key: BloodshotStepKey;
  label: string;
  status: BloodshotStepStatus;
  command?: string;
  timeoutMs?: number;
  durationMs?: number;
  exitCode?: number | null;
  timedOut?: boolean;
  error?: string;
  missing?: string[];
  logs: string;
}

interface RunSummary {
  runId: string;
  ok: boolean;
  totalMs: number;
  error?: string;
  failedCommand?: string;
  exitCode?: number | null;
  missing?: string[];
}

const STEP_ORDER: { key: BloodshotStepKey; label: string }[] = [
  { key: 'environment', label: '1. Environment check' },
  { key: 'install', label: '2. Install Bloodshot' },
  { key: 'run', label: '3. Run Bloodshot' },
  { key: 'verify', label: '4. Verify MP4 output' },
];

function createInitialSteps(): Record<BloodshotStepKey, StepViewState> {
  return {
    environment: { key: 'environment', label: '1. Environment check', status: 'pending', logs: '' },
    install: { key: 'install', label: '2. Install Bloodshot', status: 'pending', logs: '' },
    run: { key: 'run', label: '3. Run Bloodshot', status: 'pending', logs: '' },
    verify: { key: 'verify', label: '4. Verify MP4 output', status: 'pending', logs: '' },
  };
}

function StepIcon({ status }: { status: BloodshotStepStatus }) {
  if (status === 'pass') {
    return <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-400" />;
  }
  if (status === 'fail') {
    return <XCircle className="h-4 w-4 shrink-0 text-rose-400" />;
  }
  if (status === 'running') {
    return <Loader2 className="h-4 w-4 shrink-0 animate-spin text-[#E5A93C]" />;
  }
  return <Minus className="h-4 w-4 shrink-0 text-[#525866]" />;
}

interface BloodshotTestSectionProps {
  runTrigger: number;
  onRunningChange?: (running: boolean) => void;
}

export default function BloodshotTestSection({
  runTrigger,
  onRunningChange,
}: BloodshotTestSectionProps) {
  const [steps, setSteps] = useState<Record<BloodshotStepKey, StepViewState>>(createInitialSteps);
  const [running, setRunning] = useState(false);
  const [summary, setSummary] = useState<RunSummary | null>(null);
  const [video, setVideo] = useState<BloodshotVideoMeta | null>(null);
  const [requestError, setRequestError] = useState<string | null>(null);
  const [tmpDir, setTmpDir] = useState<string | null>(null);

  const abortRef = useRef<AbortController | null>(null);
  const runningRef = useRef(false);
  const lastTriggerRef = useRef(0);
  const logRefs = useRef<Partial<Record<BloodshotStepKey, HTMLPreElement | null>>>({});

  const setRunningState = useCallback(
    (next: boolean) => {
      runningRef.current = next;
      setRunning(next);
      onRunningChange?.(next);
    },
    [onRunningChange]
  );

  const handleStop = useCallback(() => {
    abortRef.current?.abort();
  }, []);

  const handleEvent = useCallback((event: BloodshotStreamEvent) => {
    switch (event.type) {
      case 'run_start': {
        setTmpDir(event.tmpDir);
        break;
      }
      case 'step_start': {
        setSteps((prev) => ({
          ...prev,
          [event.step]: {
            ...prev[event.step],
            status: 'running',
            command: event.command,
            timeoutMs: event.timeoutMs,
            error: undefined,
            exitCode: undefined,
            timedOut: false,
            missing: undefined,
            durationMs: undefined,
          },
        }));
        break;
      }
      case 'step_log': {
        setSteps((prev) => {
          const current = prev[event.step];
          const nextLogs = current.logs + event.text;
          return {
            ...prev,
            [event.step]: {
              ...current,
              logs: nextLogs.length > 150_000 ? nextLogs.slice(-150_000) : nextLogs,
            },
          };
        });
        window.requestAnimationFrame(() => {
          const el = logRefs.current[event.step];
          if (el) el.scrollTop = el.scrollHeight;
        });
        break;
      }
      case 'step_end': {
        setSteps((prev) => ({
          ...prev,
          [event.step]: {
            ...prev[event.step],
            status: event.status,
            durationMs: event.durationMs,
            command: event.command ?? prev[event.step].command,
            exitCode: event.exitCode,
            timedOut: event.timedOut,
            error: event.error,
            missing: event.missing,
          },
        }));
        break;
      }
      case 'video_ready': {
        if (event.video.mp4Valid) {
          setVideo(event.video);
        }
        break;
      }
      case 'run_end': {
        setSummary({
          runId: event.runId,
          ok: event.ok,
          totalMs: event.totalMs,
          error: event.error,
          failedCommand: event.failedCommand,
          exitCode: event.exitCode,
          missing: event.missing,
        });
        if (event.video && event.video.mp4Valid) {
          setVideo(event.video);
        }
        break;
      }
    }
  }, []);

  const startTest = useCallback(async () => {
    if (runningRef.current) return;

    setRunningState(true);
    setSteps(createInitialSteps());
    setSummary(null);
    setVideo(null);
    setRequestError(null);
    setTmpDir(null);

    const controller = new AbortController();
    abortRef.current = controller;
    let receivedRunEnd = false;

    try {
      const response = await fetch('/api/bloodshot-test', {
        method: 'POST',
        signal: controller.signal,
        cache: 'no-store',
      });

      if (!response.ok) {
        let message = `Server returned HTTP ${response.status}.`;
        try {
          const data = (await response.json()) as { error?: string };
          if (data?.error) message = data.error;
        } catch {
          // keep HTTP status message
        }
        setRequestError(message);
        return;
      }

      if (!response.body) {
        setRequestError('Server did not return a live output stream.');
        return;
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        let newlineIndex = buffer.indexOf('\n');
        while (newlineIndex !== -1) {
          const line = buffer.slice(0, newlineIndex).trim();
          buffer = buffer.slice(newlineIndex + 1);
          if (line.length > 0) {
            try {
              const event = JSON.parse(line) as BloodshotStreamEvent;
              if (event.type === 'run_end') receivedRunEnd = true;
              handleEvent(event);
            } catch {
              // ignore malformed line fragments
            }
          }
          newlineIndex = buffer.indexOf('\n');
        }
      }

      const trailing = buffer.trim();
      if (trailing.length > 0) {
        try {
          const event = JSON.parse(trailing) as BloodshotStreamEvent;
          if (event.type === 'run_end') receivedRunEnd = true;
          handleEvent(event);
        } catch {
          // ignore trailing incomplete JSON
        }
      }

      if (!receivedRunEnd && !controller.signal.aborted) {
        setRequestError('Stream closed unexpectedly before the test completed.');
      }
    } catch (err) {
      if (controller.signal.aborted) {
        setRequestError('Test stopped.');
      } else {
        setRequestError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      abortRef.current = null;
      setRunningState(false);
    }
  }, [handleEvent, setRunningState]);

  useEffect(() => {
    if (runTrigger > 0 && runTrigger !== lastTriggerRef.current) {
      lastTriggerRef.current = runTrigger;
      const timer = window.setTimeout(() => {
        void startTest();
      }, 0);
      return () => window.clearTimeout(timer);
    }
  }, [runTrigger, startTest]);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  const hasStarted =
    running ||
    summary !== null ||
    requestError !== null ||
    STEP_ORDER.some((s) => steps[s.key].status !== 'pending');

  return (
    <div className="space-y-4">
      {/* Intro & Controls */}
      <div className="rounded-xl border border-[#1E222B] bg-[#14171D] p-3">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <h3 className="text-xs font-semibold text-[#F2F3F5]">
              Bloodshot Runtime Test
            </h3>
            <p className="mt-1 text-[11px] leading-relaxed text-[#8E95A2]">
              Runs on this app&apos;s server using the official installer into a temp folder, executes{' '}
              <code className="font-mono text-[#CBD0DA]">bloodshot version</code> and{' '}
              <code className="font-mono text-[#CBD0DA]">BLOODSHOT_TRACE=cpu bloodshot demo copper_relay -o out.mp4</code>.
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            {running ? (
              <button
                type="button"
                onClick={handleStop}
                className="inline-flex min-h-[32px] items-center gap-1.5 rounded-lg border border-rose-500/40 bg-rose-950/30 px-2.5 text-xs font-medium text-rose-200 transition-colors hover:bg-rose-950/50 whitespace-nowrap"
              >
                <Square className="h-3 w-3 fill-current" />
                <span>Stop</span>
              </button>
            ) : (
              <button
                type="button"
                onClick={() => void startTest()}
                className="inline-flex min-h-[32px] items-center gap-1.5 rounded-lg border border-[#E5A93C]/50 bg-[#E5A93C]/15 px-2.5 text-xs font-medium text-[#F5C563] transition-colors hover:bg-[#E5A93C]/25 whitespace-nowrap"
              >
                {hasStarted ? (
                  <>
                    <RotateCcw className="h-3.5 w-3.5" />
                    <span>Re-run</span>
                  </>
                ) : (
                  <>
                    <Play className="h-3.5 w-3.5 fill-current" />
                    <span>Run Test</span>
                  </>
                )}
              </button>
            )}
          </div>
        </div>
        {tmpDir && (
          <p className="mt-2 truncate border-t border-[#1F242E] pt-2 font-mono text-[10px] text-[#7D8594]">
            Temp dir: {tmpDir}
          </p>
        )}
      </div>

      {/* Request-level error (e.g. 409 already running, network abort) */}
      {requestError && (
        <div className="rounded-xl border border-rose-500/35 bg-rose-950/25 p-3 text-xs text-rose-200">
          <div className="flex items-center gap-1.5 font-semibold text-rose-300">
            <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
            <span>Test aborted or rejected</span>
          </div>
          <pre className="mt-1.5 whitespace-pre-wrap break-words font-mono text-[11px]">
            {requestError}
          </pre>
        </div>
      )}

      {/* Failure summary banner */}
      {summary && !summary.ok && (
        <div className="space-y-2 rounded-xl border border-rose-500/35 bg-rose-950/25 p-3 text-xs">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 font-semibold text-rose-300">
              <XCircle className="h-4 w-4 shrink-0" />
              <span>Bloodshot Test Failed</span>
            </div>
            <span className="font-mono text-[11px] text-rose-200/80 tabular-nums">
              {formatDurationMs(summary.totalMs)}
            </span>
          </div>

          {summary.failedCommand && (
            <div>
              <p className="text-[10px] font-medium uppercase tracking-wide text-rose-300/80">
                Command
              </p>
              <pre className="mt-0.5 whitespace-pre-wrap break-words rounded-lg bg-[#0B0C0E] px-2 py-1.5 font-mono text-[11px] text-[#F2F3F5]">
                {summary.failedCommand}
              </pre>
            </div>
          )}

          <div className="flex items-center gap-2 text-[11px] text-rose-200">
            <span className="text-rose-300/80">Exit code:</span>
            <span className="font-mono tabular-nums">
              {summary.exitCode === null || summary.exitCode === undefined
                ? 'none (timeout / spawn error / aborted)'
                : summary.exitCode}
            </span>
          </div>

          {summary.missing && summary.missing.length > 0 && (
            <div>
              <p className="text-[10px] font-medium uppercase tracking-wide text-amber-300">
                What is missing
              </p>
              <ul className="mt-1 list-disc space-y-0.5 pl-4 text-[11px] text-amber-200">
                {summary.missing.map((item, idx) => (
                  <li key={idx}>{item}</li>
                ))}
              </ul>
            </div>
          )}

          {summary.error && (
            <div>
              <p className="text-[10px] font-medium uppercase tracking-wide text-rose-300/80">
                Full error
              </p>
              <pre className="mt-0.5 max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-rose-500/25 bg-[#0B0C0E] p-2 font-mono text-[11px] leading-relaxed text-rose-200">
                {summary.error}
              </pre>
            </div>
          )}
        </div>
      )}

      {/* Video Player (ONLY when real verified MP4 exists) */}
      {video && video.mp4Valid && (
        <div className="space-y-2.5 rounded-xl border border-emerald-500/35 bg-emerald-950/15 p-3">
          <div className="flex items-center justify-between gap-2 text-xs">
            <div className="flex items-center gap-1.5 font-semibold text-emerald-300">
              <CheckCircle2 className="h-4 w-4 shrink-0" />
              <span>Rendered MP4 Verified</span>
            </div>
            <span className="font-mono text-[11px] text-emerald-200 tabular-nums">
              {(video.renderMs / 1000).toFixed(2)}s render · {formatBytes(video.sizeBytes)}
            </span>
          </div>
          <video
            key={video.runId}
            src={video.videoUrl}
            controls
            playsInline
            preload="metadata"
            className="w-full rounded-lg border border-[#1E222B] bg-black"
          />
          <div className="flex items-center justify-between text-[11px] text-[#939AA8]">
            <span className="font-mono">{video.fileName}</span>
            {summary && (
              <span className="font-mono tabular-nums">
                Total run: {formatDurationMs(summary.totalMs)}
              </span>
            )}
          </div>
        </div>
      )}

      {/* Step Cards with live output */}
      <div className="space-y-3">
        {STEP_ORDER.map(({ key }) => {
          const step = steps[key];
          const showBody =
            step.status !== 'pending' ||
            step.logs.length > 0 ||
            Boolean(step.error) ||
            Boolean(step.missing && step.missing.length > 0);

          return (
            <div
              key={key}
              className="rounded-xl border border-[#1E222B] bg-[#0E1014] p-3"
            >
              <div className="flex items-center justify-between gap-2 text-xs">
                <div className="flex min-w-0 items-center gap-2">
                  <StepIcon status={step.status} />
                  <span className="truncate font-medium text-[#F2F3F5]">
                    {step.label}
                  </span>
                </div>
                <div className="flex shrink-0 items-center gap-2 font-mono text-[11px] tabular-nums">
                  {step.timedOut && (
                    <span className="text-rose-400">timeout</span>
                  )}
                  {step.exitCode !== undefined && step.exitCode !== null && (
                    <span
                      className={
                        step.exitCode === 0 ? 'text-emerald-400' : 'text-rose-400'
                      }
                    >
                      exit {step.exitCode}
                    </span>
                  )}
                  <span className="text-[#8E95A2]">
                    {step.durationMs !== undefined
                      ? formatDurationMs(step.durationMs)
                      : step.status === 'running'
                        ? 'running…'
                        : '—'}
                  </span>
                </div>
              </div>

              {showBody && (
                <div className="mt-2.5 space-y-2 border-t border-[#1A1D24] pt-2.5">
                  {step.command && (
                    <div className="rounded-lg bg-[#0B0C0E] px-2.5 py-1.5 font-mono text-[10px] leading-relaxed text-[#9DA5B4] break-all">
                      $ {step.command}
                    </div>
                  )}

                  {step.logs.length > 0 && (
                    <pre
                      ref={(el) => {
                        logRefs.current[key] = el;
                      }}
                      className="max-h-52 overflow-auto rounded-lg border border-[#1A1D24] bg-[#0B0C0E] p-2.5 font-mono text-[11px] leading-relaxed text-[#D8DCE4] whitespace-pre-wrap break-words"
                    >
                      {step.logs}
                    </pre>
                  )}

                  {step.missing && step.missing.length > 0 && (
                    <div className="rounded-lg border border-amber-500/25 bg-amber-950/20 px-2.5 py-2 text-[11px]">
                      <p className="font-medium text-amber-300">
                        {step.status === 'fail' ? 'Missing / Blocking:' : 'Detected Gaps:'}
                      </p>
                      <ul className="mt-1 list-disc space-y-0.5 pl-4 text-amber-200/90">
                        {step.missing.map((item, idx) => (
                          <li key={idx}>{item}</li>
                        ))}
                      </ul>
                    </div>
                  )}

                  {step.error && (
                    <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-rose-500/30 bg-rose-950/25 p-2 font-mono text-[11px] text-rose-200">
                      {step.error}
                    </pre>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
