'use client';

import { useState } from 'react';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Copy,
  Loader2,
  Minus,
  Terminal,
  X,
  XCircle,
} from 'lucide-react';
import { formatBytes, formatDurationMs, formatSeconds } from '@/lib/format';
import type { ChatRunItem, StepStatus } from '@/lib/types';
import BloodshotTestSection from './BloodshotTestSection';

interface DevPanelProps {
  run: ChatRunItem | null;
  onClose: () => void;
}

type DevTab = 'overview' | 'plan' | 'code' | 'frames';

function CopyButton({ text, label = 'Copy' }: { text: string; label?: string }) {
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard API may be unavailable in restricted contexts
    }
  };

  return (
    <button
      type="button"
      onClick={handleCopy}
      className="inline-flex min-h-[32px] items-center gap-1.5 rounded-lg border border-[#262B36] bg-[#171A20] px-2.5 text-xs font-medium text-[#CBD0DA] transition-colors hover:bg-[#1E222B] hover:text-[#F2F3F5] whitespace-nowrap shrink-0"
    >
      {copied ? (
        <>
          <Check className="h-3.5 w-3.5 text-emerald-400" />
          <span>Copied</span>
        </>
      ) : (
        <>
          <Copy className="h-3.5 w-3.5" />
          <span>{label}</span>
        </>
      )}
    </button>
  );
}

function CodeBlock({
  title,
  text,
  emptyText = 'Not recorded yet.',
  maxHeightClass = 'max-h-72',
}: {
  title: string;
  text?: string;
  emptyText?: string;
  maxHeightClass?: string;
}) {
  const hasContent = Boolean(text && text.length > 0);
  return (
    <div className="border-t border-[#1D2028] pt-3 first:border-t-0 first:pt-0">
      <div className="mb-2 flex items-center justify-between gap-2">
        <span className="text-xs font-medium text-[#CBD0DA]">{title}</span>
        {hasContent && text && <CopyButton text={text} />}
      </div>
      {hasContent ? (
        <pre
          className={`${maxHeightClass} overflow-auto rounded-xl border border-[#1E222B] bg-[#0B0C0E] p-3 font-mono text-[11px] leading-relaxed text-[#D8DCE4] whitespace-pre-wrap break-words`}
        >
          {text}
        </pre>
      ) : (
        <p className="text-xs text-[#666D7A]">{emptyText}</p>
      )}
    </div>
  );
}

function StepStatusIcon({ status }: { status: StepStatus }) {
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

export default function DevPanel({ run, onClose }: DevPanelProps) {
  const [tab, setTab] = useState<DevTab>('overview');
  const [showBloodshot, setShowBloodshot] = useState(false);
  const [bloodshotRunTrigger, setBloodshotRunTrigger] = useState(0);
  const [bloodshotRunning, setBloodshotRunning] = useState(false);

  const handleOpenBloodshotTest = () => {
    setShowBloodshot(true);
    if (!bloodshotRunning) {
      setBloodshotRunTrigger((prev) => prev + 1);
    }
  };

  const tabs: { id: DevTab; label: string }[] = [
    { id: 'overview', label: 'Steps' },
    { id: 'plan', label: 'Plan' },
    { id: 'code', label: 'Code' },
    { id: 'frames', label: 'Frames' },
  ];

  return (
    <aside
      aria-label="Developer Panel"
      className="flex h-full w-full flex-col border-l border-[#1D2028] bg-[#101216]"
    >
      {/* Header */}
      <div className="flex h-[52px] shrink-0 items-center justify-between gap-2 border-b border-[#1D2028] px-4">
        <div className="min-w-0">
          <h2 className="truncate text-sm font-semibold text-[#F2F3F5]">
            Developer Option
          </h2>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            onClick={handleOpenBloodshotTest}
            className={`inline-flex min-h-[32px] items-center gap-1.5 rounded-lg border px-2.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
              showBloodshot
                ? 'border-[#E5A93C]/60 bg-[#E5A93C]/20 text-[#F5C563]'
                : 'border-[#262B36] bg-[#171A20] text-[#CBD0DA] hover:bg-[#1E222B] hover:text-[#F2F3F5]'
            }`}
          >
            {bloodshotRunning ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin text-[#E5A93C]" />
            ) : (
              <Terminal className="h-3.5 w-3.5" />
            )}
            <span>Bloodshot Test</span>
          </button>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close Developer Option"
            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-[#939AA8] transition-colors hover:bg-[#1A1E26] hover:text-[#F2F3F5]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      </div>

      {/* Tabs */}
      <div className="flex shrink-0 items-center gap-1 border-b border-[#1D2028] px-3 py-2">
        {tabs.map((item) => {
          const active = !showBloodshot && tab === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => {
                setShowBloodshot(false);
                setTab(item.id);
              }}
              className={`min-h-[34px] flex-1 rounded-lg px-2.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                active
                  ? 'bg-[#1D2129] text-[#F2F3F5]'
                  : 'text-[#8E95A2] hover:text-[#CBD0DA]'
              }`}
            >
              {item.label}
            </button>
          );
        })}
      </div>

      {/* Body */}
      <div className="flex-1 overflow-y-auto px-4 py-4">
        <div className={showBloodshot ? 'block' : 'hidden'}>
          <BloodshotTestSection
            runTrigger={bloodshotRunTrigger}
            onRunningChange={setBloodshotRunning}
          />
        </div>

        <div className={showBloodshot ? 'hidden' : 'block'}>
        {!run ? (
          <p className="py-10 text-center text-xs text-[#666D7A]">
            Send a script to inspect timings, prompts, raw AI responses, frame checks, and recording telemetry.
          </p>
        ) : (
          <div className="space-y-5">
            {tab === 'overview' && (
              <>
                {/* Key Metadata */}
                <dl className="divide-y divide-[#1A1D24] border-y border-[#1A1D24] text-xs">
                  <div className="flex items-center justify-between gap-3 py-2">
                    <dt className="text-[#8E95A2]">Model ID</dt>
                    <dd className="font-mono text-[#F2F3F5]">{run.dev.modelId}</dd>
                  </div>
                  {(run.dev.planApiMethod || run.dev.codeApiMethod) && (
                    <div className="flex items-center justify-between gap-3 py-2">
                      <dt className="text-[#8E95A2]">API method</dt>
                      <dd className="font-mono text-[#CBD0DA]">
                        {run.dev.codeApiMethod ?? run.dev.planApiMethod}
                      </dd>
                    </div>
                  )}
                  <div className="flex items-center justify-between gap-3 py-2">
                    <dt className="text-[#8E95A2]">Style file</dt>
                    <dd className="truncate font-mono text-[#F2F3F5]">
                      {run.dev.styleFileName ?? `styles/${run.style.folder}/STYLE.md`}
                    </dd>
                  </div>
                  <div className="flex items-center justify-between gap-3 py-2">
                    <dt className="text-[#8E95A2]">Style size</dt>
                    <dd className="font-mono text-[#F2F3F5] tabular-nums">
                      {formatBytes(run.dev.styleFileSizeBytes)}
                      {run.dev.styleCached !== undefined
                        ? ` · ${run.dev.styleCached ? 'cached' : 'fresh'}`
                        : ''}
                    </dd>
                  </div>
                  <div className="flex items-center justify-between gap-3 py-2">
                    <dt className="text-[#8E95A2]">Video format</dt>
                    <dd className="font-mono text-[#F2F3F5]">
                      {run.dev.video ? `${run.dev.video.formatLabel} (${run.dev.video.mimeType})` : '—'}
                    </dd>
                  </div>
                  <div className="flex items-center justify-between gap-3 py-2">
                    <dt className="text-[#8E95A2]">Video size</dt>
                    <dd className="font-mono text-[#F2F3F5] tabular-nums">
                      {formatBytes(run.dev.video?.sizeBytes)}
                    </dd>
                  </div>
                  <div className="flex items-center justify-between gap-3 py-2">
                    <dt className="text-[#8E95A2]">Duration</dt>
                    <dd className="font-mono text-[#F2F3F5] tabular-nums">
                      {run.dev.video
                        ? formatSeconds(run.dev.video.durationSec)
                        : run.dev.plan
                          ? formatSeconds(run.dev.plan.totalDurationSec)
                          : '—'}
                    </dd>
                  </div>
                  <div className="flex items-center justify-between gap-3 py-2">
                    <dt className="text-[#8E95A2]">Recording FPS</dt>
                    <dd className="font-mono text-[#F2F3F5] tabular-nums">
                      {run.dev.video
                        ? `${run.dev.video.recordingFps.toFixed(1)} fps (${run.dev.video.framesDrawn} frames)`
                        : '—'}
                    </dd>
                  </div>
                  <div className="flex items-center justify-between gap-3 py-2">
                    <dt className="text-[#8E95A2]">Retries used</dt>
                    <dd className="font-mono text-[#F2F3F5] tabular-nums">
                      {run.dev.retries.length} / 2
                    </dd>
                  </div>
                </dl>

                {/* Steps table */}
                <div>
                  <h3 className="mb-2 text-xs font-semibold text-[#CBD0DA]">
                    Pipeline Steps
                  </h3>
                  <div className="divide-y divide-[#1A1D24] border-y border-[#1A1D24]">
                    {run.steps.map((step) => (
                      <div key={step.key} className="py-2.5 text-xs">
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex min-w-0 items-center gap-2">
                            <StepStatusIcon status={step.status} />
                            <span className="font-medium text-[#F2F3F5]">
                              {step.label}
                            </span>
                            <span className="text-[#666D7A] capitalize">
                              {step.status}
                            </span>
                          </div>
                          <span className="font-mono text-[#939AA8] tabular-nums shrink-0">
                            {formatDurationMs(step.durationMs)}
                          </span>
                        </div>
                        {step.detail && (
                          <p className="mt-1 pl-6 text-[11px] text-[#8E95A2]">
                            {step.detail}
                          </p>
                        )}
                        {step.error && (
                          <pre className="mt-1.5 ml-6 whitespace-pre-wrap break-words rounded-lg border border-rose-500/25 bg-rose-950/25 p-2 font-mono text-[11px] text-rose-200">
                            {step.error}
                          </pre>
                        )}
                      </div>
                    ))}
                  </div>
                </div>

                {/* Full Errors */}
                {run.dev.errors.length > 0 && (
                  <div>
                    <h3 className="mb-2 flex items-center gap-1.5 text-xs font-semibold text-rose-300">
                      <AlertTriangle className="h-3.5 w-3.5" />
                      <span>Full Errors ({run.dev.errors.length})</span>
                    </h3>
                    <div className="space-y-2">
                      {run.dev.errors.map((errMsg, idx) => (
                        <pre
                          key={idx}
                          className="whitespace-pre-wrap break-words rounded-xl border border-rose-500/30 bg-rose-950/25 p-3 font-mono text-[11px] leading-relaxed text-rose-200"
                        >
                          {errMsg}
                        </pre>
                      ))}
                    </div>
                  </div>
                )}
              </>
            )}

            {tab === 'plan' && (
              <div className="space-y-4">
                <CodeBlock
                  title="Shot List JSON"
                  text={run.dev.plan ? JSON.stringify(run.dev.plan, null, 2) : undefined}
                  maxHeightClass="max-h-80"
                />
                <CodeBlock
                  title="Plan System Instruction"
                  text={run.dev.planSystemInstruction}
                  maxHeightClass="max-h-56"
                />
                <CodeBlock
                  title="Plan Prompt Sent (includes full STYLE.md)"
                  text={run.dev.planPromptSent}
                  maxHeightClass="max-h-64"
                />
                <CodeBlock
                  title="Plan Raw AI Response"
                  text={run.dev.planRawResponse}
                  maxHeightClass="max-h-64"
                />
              </div>
            )}

            {tab === 'code' && (
              <div className="space-y-4">
                <CodeBlock
                  title="Generated HTML Code (latest)"
                  text={run.dev.latestCode}
                  maxHeightClass="max-h-96"
                />
                <CodeBlock
                  title="Code System Instruction"
                  text={run.dev.codeSystemInstruction}
                  maxHeightClass="max-h-56"
                />
                <CodeBlock
                  title="Code Prompt Sent (initial)"
                  text={run.dev.codePromptSent}
                  maxHeightClass="max-h-64"
                />
                <CodeBlock
                  title="Code Raw AI Response (initial)"
                  text={run.dev.codeRawResponse}
                  maxHeightClass="max-h-64"
                />

                {run.dev.retries.length > 0 && (
                  <div className="border-t border-[#1D2028] pt-4">
                    <h3 className="mb-3 text-xs font-semibold text-[#F2F3F5]">
                      Retry History ({run.dev.retries.length})
                    </h3>
                    <div className="space-y-4">
                      {run.dev.retries.map((retry) => (
                        <div
                          key={retry.attempt}
                          className="space-y-3 rounded-xl border border-[#232730] bg-[#14171D] p-3"
                        >
                          <div className="flex items-center justify-between text-xs">
                            <span className="font-semibold text-[#F2F3F5]">
                              Retry {retry.attempt}
                            </span>
                            <span className="font-mono text-[#939AA8] tabular-nums">
                              code {formatDurationMs(retry.codeDurationMs)} · check{' '}
                              {formatDurationMs(retry.checkDurationMs)}
                            </span>
                          </div>
                          <CodeBlock
                            title="Failure sent back to Gemini"
                            text={retry.failureSummary}
                            maxHeightClass="max-h-40"
                          />
                          {retry.error && (
                            <CodeBlock
                              title="Retry Error"
                              text={retry.error}
                              maxHeightClass="max-h-40"
                            />
                          )}
                          <CodeBlock
                            title={`Retry ${retry.attempt} Prompt`}
                            text={retry.promptSent}
                            maxHeightClass="max-h-48"
                          />
                          <CodeBlock
                            title={`Retry ${retry.attempt} Raw Response`}
                            text={retry.rawResponse}
                            maxHeightClass="max-h-48"
                          />
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )}

            {tab === 'frames' && (
              <div className="space-y-4">
                {!run.dev.checkResult ? (
                  <p className="py-8 text-center text-xs text-[#666D7A]">
                    Frame check has not run yet.
                  </p>
                ) : (
                  <>
                    <dl className="divide-y divide-[#1A1D24] border-y border-[#1A1D24] text-xs">
                      <div className="flex items-center justify-between py-2">
                        <dt className="text-[#8E95A2]">Result</dt>
                        <dd
                          className={
                            run.dev.checkResult.ok
                              ? 'font-medium text-emerald-400'
                              : 'font-medium text-rose-400'
                          }
                        >
                          {run.dev.checkResult.ok ? 'PASS' : 'FAIL'}
                        </dd>
                      </div>
                      <div className="flex items-center justify-between py-2">
                        <dt className="text-[#8E95A2]">Canvas</dt>
                        <dd className="font-mono text-[#F2F3F5] tabular-nums">
                          {run.dev.checkResult.canvasWidth}×
                          {run.dev.checkResult.canvasHeight} (
                          {run.dev.checkResult.contextType})
                        </dd>
                      </div>
                      <div className="flex items-center justify-between py-2">
                        <dt className="text-[#8E95A2]">READY reached</dt>
                        <dd className="font-mono text-[#F2F3F5]">
                          {run.dev.checkResult.readyReached ? 'true' : 'false'}
                        </dd>
                      </div>
                      <div className="flex items-center justify-between py-2">
                        <dt className="text-[#8E95A2]">Blank frames</dt>
                        <dd className="font-mono text-[#F2F3F5] tabular-nums">
                          {run.dev.checkResult.blankCount} /{' '}
                          {run.dev.checkResult.frames.length}
                        </dd>
                      </div>
                      <div className="flex items-center justify-between py-2">
                        <dt className="text-[#8E95A2]">Max frame diff</dt>
                        <dd className="font-mono text-[#F2F3F5] tabular-nums">
                          {run.dev.checkResult.maxDiff.toFixed(2)}
                        </dd>
                      </div>
                      <div className="flex items-center justify-between py-2">
                        <dt className="text-[#8E95A2]">Check time</dt>
                        <dd className="font-mono text-[#F2F3F5] tabular-nums">
                          {formatDurationMs(run.dev.checkResult.durationMs)}
                        </dd>
                      </div>
                    </dl>

                    {run.dev.checkResult.errors.length > 0 && (
                      <div className="space-y-1.5">
                        <h4 className="text-xs font-semibold text-rose-300">
                          Check Errors
                        </h4>
                        <pre className="whitespace-pre-wrap break-words rounded-xl border border-rose-500/30 bg-rose-950/25 p-3 font-mono text-[11px] text-rose-200">
                          {run.dev.checkResult.errors.join('\n')}
                        </pre>
                      </div>
                    )}

                    {run.dev.checkResult.warnings.length > 0 && (
                      <div className="space-y-1.5">
                        <h4 className="text-xs font-semibold text-amber-300">
                          Warnings
                        </h4>
                        <pre className="whitespace-pre-wrap break-words rounded-xl border border-amber-500/25 bg-amber-950/20 p-3 font-mono text-[11px] text-amber-200">
                          {run.dev.checkResult.warnings.join('\n')}
                        </pre>
                      </div>
                    )}

                    {run.dev.checkResult.frames.length > 0 && (
                      <div className="overflow-x-auto rounded-xl border border-[#1E222B]">
                        <table className="w-full text-left font-mono text-[11px] tabular-nums">
                          <thead className="border-b border-[#1E222B] bg-[#14171D] text-[#8E95A2]">
                            <tr>
                              <th className="px-2 py-2 font-medium">#</th>
                              <th className="px-2 py-2 font-medium">t (s)</th>
                              <th className="px-2 py-2 font-medium">Luma</th>
                              <th className="px-2 py-2 font-medium">Std</th>
                              <th className="px-2 py-2 font-medium">ΔPrev</th>
                              <th className="px-2 py-2 font-medium">State</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-[#1A1D24] bg-[#0B0C0E]">
                            {run.dev.checkResult.frames.map((frame) => (
                              <tr key={frame.index}>
                                <td className="px-2 py-1.5 text-[#8E95A2]">
                                  {frame.index + 1}
                                </td>
                                <td className="px-2 py-1.5 text-[#F2F3F5]">
                                  {frame.t.toFixed(2)}
                                </td>
                                <td className="px-2 py-1.5 text-[#CBD0DA]">
                                  {frame.meanLuma.toFixed(1)}
                                </td>
                                <td className="px-2 py-1.5 text-[#CBD0DA]">
                                  {frame.stdDevLuma.toFixed(1)}
                                </td>
                                <td className="px-2 py-1.5 text-[#CBD0DA]">
                                  {frame.diffFromPrev.toFixed(2)}
                                </td>
                                <td
                                  className={`px-2 py-1.5 font-medium ${
                                    frame.error || frame.blank
                                      ? 'text-rose-400'
                                      : 'text-emerald-400'
                                  }`}
                                >
                                  {frame.error
                                    ? 'ERR'
                                    : frame.blank
                                      ? 'BLANK'
                                      : 'OK'}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </>
                )}
              </div>
            )}
          </div>
        )}
        </div>
      </div>
    </aside>
  );
}
