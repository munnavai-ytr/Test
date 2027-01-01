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
  BloodshotPollResponse,
  BloodshotStepKey,
  BloodshotStepSnapshot,
  BloodshotStepStatus,
  BloodshotVideoMeta,
} from '@/lib/bloodshot-types';

const POLL_INTERVAL_MS = 1500;

const STEP_ORDER: { key: BloodshotStepKey; label: string }[] = [
  { key: 'apt', label: '1. Install ffmpeg & Vulkan packages' },
  { key: 'install', label: '2. Install Bloodshot' },
  { key: 'version', label: '3. Check bloodshot version' },
  { key: 'demo', label: '4. Render copper_relay demo' },
];

function createInitialSteps(): Record<BloodshotStepKey, BloodshotStepSnapshot> {
  return {
    apt: {
      key: 'apt',
      label: '1. Install ffmpeg & Vulkan packages',
      command:
        'sudo apt-get update && sudo apt-get install -y ffmpeg libvulkan1 mesa-vulkan-drivers libglu1-mesa libexif12',
      status: 'pending',
      logs: '',
    },
    install: {
      key: 'install',
      label: '2. Install Bloodshot',
      command:
        'BLOODSHOT_INSTALL_DIR="/tmp/bloodshot-run/bin" curl -fsSL https://anoma.ly/release/bloodshot/cli/stable/install | sh',
      status: 'pending',
      logs: '',
    },
    version: {
      key: 'version',
      label: '3. Check bloodshot version',
      command: 'bloodshot version',
      status: 'pending',
      logs: '',
    },
    demo: {
      key: 'demo',
      label: '4. Render copper_relay demo',
      command: 'bloodshot demo copper_relay -o out.mp4',
      status: 'pending',
      logs: '',
    },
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
  const [steps, setSteps] = useState<Record<BloodshotStepKey, BloodshotStepSnapshot>>(
    createInitialSteps
  );
  const [running, setRunning] = useState(false);
  const [snapshot, setSnapshot] = useState<BloodshotPollResponse | null>(null);
  const [video, setVideo] = useState<BloodshotVideoMeta | null>(null);
  const [videoBlobUrl, setVideoBlobUrl] = useState<string | null>(null);
  const [requestError, setRequestError] = useState<string | null>(null);
  const [sandboxStopped, setSandboxStopped] = useState(false);

  const cancelledRef = useRef(false);
  const runningRef = useRef(false);
  const lastTriggerRef = useRef(0);
  const blobUrlRef = useRef<string | null>(null);
  const logRefs = useRef<Partial<Record<BloodshotStepKey, HTMLPreElement | null>>>({});

  const revokeBlobUrl = useCallback(() => {
    if (blobUrlRef.current) {
      URL.revokeObjectURL(blobUrlRef.current);
      blobUrlRef.current = null;
    }
    setVideoBlobUrl(null);
  }, []);

  const setRunningState = useCallback(
    (next: boolean) => {
      runningRef.current = next;
      setRunning(next);
      onRunningChange?.(next);
    },
    [onRunningChange]
  );

  const stopSandboxOnServer = useCallback(async () => {
    try {
      const res = await fetch('/api/bloodshot-test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'stop' }),
        cache: 'no-store',
      });
      if (res.ok) {
        setSandboxStopped(true);
      }
    } catch {
      // ignore cleanup errors
    }
  }, []);

  const handleStop = useCallback(() => {
    cancelledRef.current = true;
    setRequestError('Stopping sandbox test...');
    void stopSandboxOnServer().finally(() => {
      setRequestError('Test stopped and sandbox shutdown requested.');
      setRunningState(false);
    });
  }, [setRunningState, stopSandboxOnServer]);

  const applyPollSnapshot = useCallback((data: BloodshotPollResponse) => {
    setSnapshot(data);
    setSteps((prev) => {
      const next = { ...prev };
      for (const { key } of STEP_ORDER) {
        const incoming = data.steps[key];
        if (!incoming) continue;
        next[key] = incoming;
      }
      return next;
    });

    if (data.sandboxStopped) {
      setSandboxStopped(true);
    }

    window.requestAnimationFrame(() => {
      for (const { key } of STEP_ORDER) {
        const el = logRefs.current[key];
        if (el && data.steps[key]?.status === 'running') {
          el.scrollTop = el.scrollHeight;
        }
      }
    });
  }, []);

  const startTest = useCallback(async () => {
    if (runningRef.current) return;

    cancelledRef.current = false;
    revokeBlobUrl();
    setRunningState(true);
    setSteps(createInitialSteps());
    setSnapshot(null);
    setVideo(null);
    setRequestError(null);
    setSandboxStopped(false);

    try {
      const startRes = await fetch('/api/bloodshot-test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'start' }),
        cache: 'no-store',
      });

      const startText = await startRes.text();
      let startJson: (BloodshotPollResponse & { error?: string }) | null = null;
      try {
        startJson = startText
          ? (JSON.parse(startText) as BloodshotPollResponse & { error?: string })
          : null;
      } catch {
        startJson = null;
      }

      if (!startRes.ok || !startJson || !startJson.runId) {
        const msg =
          startJson?.error ||
          startText.trim() ||
          `Server returned HTTP ${startRes.status} while starting sandbox.`;
        setRequestError(msg);
        return;
      }

      applyPollSnapshot(startJson);
      const { runId, cmdId } = startJson;

      let finalData: BloodshotPollResponse | null = null;

      while (!cancelledRef.current) {
        await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
        if (cancelledRef.current) break;

        const query = new URLSearchParams({ runId });
        if (cmdId) query.set('cmdId', cmdId);

        const pollRes = await fetch(`/api/bloodshot-test?${query.toString()}`, {
          method: 'GET',
          cache: 'no-store',
        });

        const pollText = await pollRes.text();
        let pollJson: (BloodshotPollResponse & { error?: string }) | null = null;
        try {
          pollJson = pollText
            ? (JSON.parse(pollText) as BloodshotPollResponse & { error?: string })
            : null;
        } catch {
          pollJson = null;
        }

        if (!pollRes.ok || !pollJson || !pollJson.steps) {
          const msg =
            pollJson?.error ||
            pollText.trim() ||
            `Polling failed with HTTP ${pollRes.status}.`;
          setRequestError(msg);
          await stopSandboxOnServer();
          return;
        }

        applyPollSnapshot(pollJson);

        if (pollJson.status !== 'running') {
          finalData = pollJson;
          break;
        }
      }

      if (!finalData || cancelledRef.current) {
        return;
      }

      if (finalData.status === 'complete' && finalData.video?.mp4Valid) {
        try {
          const videoRes = await fetch(finalData.video.videoUrl, { cache: 'no-store' });
          if (!videoRes.ok) {
            const errText = await videoRes.text().catch(() => '');
            setRequestError(
              `Sandbox finished, but failed downloading out.mp4 (HTTP ${videoRes.status}): ${errText}`
            );
          } else {
            const blob = await videoRes.blob();
            const objUrl = URL.createObjectURL(blob);
            blobUrlRef.current = objUrl;
            setVideoBlobUrl(objUrl);
            setVideo(finalData.video);
          }
        } catch (err) {
          setRequestError(
            `Failed loading out.mp4 from sandbox: ${err instanceof Error ? err.message : String(err)}`
          );
        } finally {
          await stopSandboxOnServer();
        }
      } else if (finalData.status === 'failed') {
        await stopSandboxOnServer();
      }
    } catch (err) {
      if (!cancelledRef.current) {
        setRequestError(err instanceof Error ? err.message : String(err));
        await stopSandboxOnServer();
      }
    } finally {
      setRunningState(false);
    }
  }, [applyPollSnapshot, revokeBlobUrl, setRunningState, stopSandboxOnServer]);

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
      cancelledRef.current = true;
      revokeBlobUrl();
    };
  }, [revokeBlobUrl]);

  const hasStarted =
    running ||
    snapshot !== null ||
    requestError !== null ||
    STEP_ORDER.some((s) => steps[s.key].status !== 'pending');

  return (
    <div className="space-y-4">
      {/* Intro & Controls */}
      <div className="rounded-xl border border-[#1E222B] bg-[#14171D] p-3">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <h3 className="text-xs font-semibold text-[#F2F3F5]">
              Bloodshot Sandbox Test
            </h3>
            <p className="mt-1 text-[11px] leading-relaxed text-[#8E95A2]">
              Runs in an ephemeral 4-vCPU Vercel Sandbox (<code className="font-mono text-[#CBD0DA]">bloodshot-test</code>, Ubuntu, 10m timeout) using OIDC, installs ffmpeg/Vulkan &amp; Bloodshot, renders{' '}
              <code className="font-mono text-[#CBD0DA]">out.mp4</code>, then stops the sandbox.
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
        {snapshot && (
          <div className="mt-2 flex flex-wrap items-center justify-between gap-2 border-t border-[#1F242E] pt-2 font-mono text-[10px] text-[#7D8594]">
            <span>
              Sandbox: {snapshot.sandboxName} ({sandboxStopped ? 'stopped' : snapshot.sandboxStatus})
            </span>
            <span className="tabular-nums">
              Elapsed: {formatDurationMs(snapshot.totalMs)}
            </span>
          </div>
        )}
      </div>

      {/* Request-level error (e.g. 409 already running, OIDC missing, stop) */}
      {requestError && (
        <div className="rounded-xl border border-rose-500/35 bg-rose-950/25 p-3 text-xs text-rose-200">
          <div className="flex items-center gap-1.5 font-semibold text-rose-300">
            <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
            <span>Sandbox request error</span>
          </div>
          <pre className="mt-1.5 whitespace-pre-wrap break-words font-mono text-[11px]">
            {requestError}
          </pre>
        </div>
      )}

      {/* Failure summary banner */}
      {snapshot && snapshot.status === 'failed' && (
        <div className="space-y-2 rounded-xl border border-rose-500/35 bg-rose-950/25 p-3 text-xs">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 font-semibold text-rose-300">
              <XCircle className="h-4 w-4 shrink-0" />
              <span>Bloodshot Sandbox Test Failed</span>
            </div>
            <span className="font-mono text-[11px] text-rose-200/80 tabular-nums">
              {formatDurationMs(snapshot.totalMs)}
            </span>
          </div>

          {snapshot.failedCommand && (
            <div>
              <p className="text-[10px] font-medium uppercase tracking-wide text-rose-300/80">
                Command
              </p>
              <pre className="mt-0.5 whitespace-pre-wrap break-words rounded-lg bg-[#0B0C0E] px-2 py-1.5 font-mono text-[11px] text-[#F2F3F5]">
                {snapshot.failedCommand}
              </pre>
            </div>
          )}

          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-rose-200">
            <span>
              <span className="text-rose-300/80">Exit code: </span>
              <span className="font-mono tabular-nums">
                {snapshot.exitCode === null || snapshot.exitCode === undefined
                  ? 'none'
                  : snapshot.exitCode}
              </span>
            </span>
            {sandboxStopped && (
              <span className="font-mono text-rose-300/80">Sandbox stopped</span>
            )}
          </div>

          {snapshot.error && (
            <div>
              <p className="text-[10px] font-medium uppercase tracking-wide text-rose-300/80">
                Full error
              </p>
              <pre className="mt-0.5 max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-rose-500/25 bg-[#0B0C0E] p-2 font-mono text-[11px] leading-relaxed text-rose-200">
                {snapshot.error}
              </pre>
            </div>
          )}
        </div>
      )}

      {/* Video Player (ONLY when real verified MP4 was downloaded from sandbox) */}
      {video && video.mp4Valid && videoBlobUrl && (
        <div className="space-y-2.5 rounded-xl border border-emerald-500/35 bg-emerald-950/15 p-3">
          <div className="flex items-center justify-between gap-2 text-xs">
            <div className="flex items-center gap-1.5 font-semibold text-emerald-300">
              <CheckCircle2 className="h-4 w-4 shrink-0" />
              <span>Rendered MP4 Verified</span>
            </div>
            <span className="font-mono text-[11px] text-emerald-200 tabular-nums">
              {formatDurationMs(video.renderMs)} render · {formatBytes(video.sizeBytes)}
            </span>
          </div>
          <video
            key={video.runId}
            src={videoBlobUrl}
            controls
            autoPlay
            playsInline
            preload="metadata"
            className="w-full rounded-lg border border-[#1E222B] bg-black"
          />
          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-[#939AA8]">
            <span className="font-mono">{video.fileName}</span>
            {snapshot && (
              <span className="font-mono tabular-nums">
                Total time: {formatDurationMs(snapshot.totalMs)}
                {sandboxStopped ? ' · Sandbox stopped' : ''}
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
            Boolean(step.error);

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
                        : step.status === 'skipped'
                          ? 'skipped'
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
