export type BloodshotStepKey = 'apt' | 'install' | 'version' | 'demo';
export type BloodshotStepStatus = 'pending' | 'running' | 'pass' | 'fail' | 'skipped';

export interface BloodshotStepSnapshot {
  key: BloodshotStepKey;
  label: string;
  command: string;
  status: BloodshotStepStatus;
  durationMs?: number;
  exitCode?: number | null;
  error?: string;
  logs: string;
}

export interface BloodshotVideoMeta {
  runId: string;
  videoUrl: string;
  fileName: string;
  sizeBytes: number;
  renderMs: number;
  mp4Valid: boolean;
}

export interface BloodshotPollResponse {
  runId: string;
  cmdId?: string;
  sandboxName: string;
  sandboxStatus: string;
  status: 'running' | 'complete' | 'failed';
  startedAt: string;
  totalMs: number;
  renderMs?: number;
  steps: Record<BloodshotStepKey, BloodshotStepSnapshot>;
  failedCommand?: string;
  exitCode?: number | null;
  error?: string;
  video?: BloodshotVideoMeta;
  sandboxStopped?: boolean;
}
