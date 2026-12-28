'use client';

import {
  AlertCircle,
  CheckCircle2,
  Code2,
  Download,
  Loader2,
  Minus,
  XCircle,
} from 'lucide-react';
import { formatBytes, formatDurationMs, formatSeconds, safeFileExtension } from '@/lib/format';
import type { ChatRunItem, StepStatus } from '@/lib/types';

interface RunMessageCardProps {
  run: ChatRunItem;
  isInspected: boolean;
  onInspect: () => void;
}

function StepIcon({ status }: { status: StepStatus }) {
  if (status === 'pass') {
    return <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-400" />;
  }
  if (status === 'fail') {
    return <XCircle className="h-4 w-4 shrink-0 text-rose-400" />;
  }
  if (status === 'running') {
    return <Loader2 className="h-4 w-4 shrink-0 animate-spin text-[#E5A93C]" />;
  }
  return <Minus className="h-4 w-4 shrink-0 text-[#49505E]" />;
}

export default function RunMessageCard({
  run,
  isInspected,
  onInspect,
}: RunMessageCardProps) {
  const downloadName = run.video
    ? `${run.style.folder}-${run.id.slice(0, 6)}.${safeFileExtension(run.video.mimeType)}`
    : '';

  return (
    <article className="space-y-4">
      {/* User message */}
      <div className="flex flex-col items-end gap-1">
        <div className="max-w-[90%] rounded-2xl rounded-tr-sm border border-[#232730] bg-[#171A20] px-4 py-3 text-sm leading-relaxed text-[#F2F3F5] sm:max-w-[78%] whitespace-pre-wrap break-words font-bengali-aware">
          {run.script}
        </div>
        <div className="flex items-center gap-2 pr-1 text-xs text-[#8E95A2]">
          <span>{run.style.nameEn}</span>
          <span aria-hidden="true">·</span>
          <span className="font-mono text-[11px]">{run.style.folder}</span>
        </div>
      </div>

      {/* Assistant progress + output */}
      <div className="max-w-full space-y-3 sm:max-w-[540px]">
        <div className="divide-y divide-[#1A1D24] border-y border-[#1A1D24]">
          {run.steps.map((step) => {
            const isRecordRunning =
              step.key === 'record' && step.status === 'running' && run.recordProgress;
            return (
              <div key={step.key} className="py-2 text-xs">
                <div className="flex items-center justify-between gap-3">
                  <div className="flex min-w-0 items-center gap-2.5">
                    <StepIcon status={step.status} />
                    <span
                      className={
                        step.status === 'pending' || step.status === 'skipped'
                          ? 'text-[#666D7A]'
                          : 'text-[#E6E8EC] font-medium'
                      }
                    >
                      {step.label}
                    </span>
                    {step.detail && (
                      <span className="truncate text-[#8E95A2]">{step.detail}</span>
                    )}
                  </div>
                  <span className="font-mono text-[11px] text-[#8E95A2] tabular-nums shrink-0">
                    {step.durationMs !== undefined
                      ? formatDurationMs(step.durationMs)
                      : step.status === 'skipped'
                        ? 'skipped'
                        : ''}
                  </span>
                </div>

                {isRecordRunning && run.recordProgress && (
                  <div className="mt-2 pl-6">
                    <div className="h-1.5 w-full overflow-hidden rounded-full bg-[#1C2028]">
                      <div
                        className="h-full rounded-full bg-[#E5A93C] transition-all duration-200"
                        style={{ width: `${run.recordProgress.pct}%` }}
                      />
                    </div>
                    <p className="mt-1 font-mono text-[11px] text-[#8E95A2] tabular-nums">
                      {run.recordProgress.pct}% ·{' '}
                      {run.recordProgress.currentTime.toFixed(1)}s /{' '}
                      {run.recordProgress.dur.toFixed(1)}s ·{' '}
                      {run.recordProgress.fps.toFixed(1)} fps
                    </p>
                  </div>
                )}
              </div>
            );
          })}
        </div>

        {/* Error display (real error, never fake fallback) */}
        {run.error && (
          <div className="rounded-xl border border-rose-500/30 bg-rose-950/20 p-3.5">
            <div className="mb-1.5 flex items-center gap-2 text-xs font-semibold text-rose-300">
              <AlertCircle className="h-4 w-4 shrink-0" />
              <span>Generation failed</span>
            </div>
            <pre className="whitespace-pre-wrap break-words font-mono text-[11px] leading-relaxed text-rose-100/90">
              {run.error}
            </pre>
          </div>
        )}

        {/* Video Player */}
        {run.video && (
          <div className="space-y-2.5 pt-1">
            <div className="w-full max-w-[290px] overflow-hidden rounded-2xl border border-[#232730] bg-black sm:max-w-[310px]">
              <video
                src={run.video.blobUrl}
                controls
                playsInline
                loop
                className="aspect-[9/16] w-full bg-black object-contain"
              />
            </div>

            <div className="flex flex-wrap items-center gap-x-3 gap-y-2 text-xs text-[#939AA8]">
              <span className="font-mono text-[11px] text-[#CBD0DA]">
                {run.video.formatLabel}
              </span>
              <span aria-hidden="true">·</span>
              <span className="font-mono text-[11px] tabular-nums">
                {formatBytes(run.video.sizeBytes)}
              </span>
              <span aria-hidden="true">·</span>
              <span className="font-mono text-[11px] tabular-nums">
                {formatSeconds(run.video.durationSec)}
              </span>
              <span aria-hidden="true">·</span>
              <span className="font-mono text-[11px] tabular-nums">
                {run.video.recordingFps.toFixed(1)} fps
              </span>
            </div>

            <div className="flex items-center gap-2">
              <a
                href={run.video.blobUrl}
                download={downloadName}
                className="inline-flex min-h-[38px] items-center gap-1.5 rounded-xl border border-[#252A34] bg-[#14171D] px-3 text-xs font-medium text-[#E6E8EC] transition-colors hover:bg-[#1C2029]"
              >
                <Download className="h-3.5 w-3.5" />
                <span>Download</span>
              </a>
              <button
                type="button"
                onClick={onInspect}
                className={`inline-flex min-h-[38px] items-center gap-1.5 rounded-xl border px-3 text-xs font-medium transition-colors ${
                  isInspected
                    ? 'border-[#E5A93C]/50 bg-[#E5A93C]/10 text-[#E5A93C]'
                    : 'border-[#252A34] bg-[#14171D] text-[#939AA8] hover:text-[#F2F3F5]'
                }`}
              >
                <Code2 className="h-3.5 w-3.5" />
                <span>Inspect</span>
              </button>
            </div>
          </div>
        )}

        {/* Inspect trigger when failed */}
        {!run.video && run.status === 'failed' && (
          <div>
            <button
              type="button"
              onClick={onInspect}
              className="inline-flex min-h-[36px] items-center gap-1.5 rounded-xl border border-[#252A34] bg-[#14171D] px-3 text-xs font-medium text-[#939AA8] transition-colors hover:text-[#F2F3F5]"
            >
              <Code2 className="h-3.5 w-3.5" />
              <span>Inspect details</span>
            </button>
          </div>
        )}
      </div>
    </article>
  );
}
