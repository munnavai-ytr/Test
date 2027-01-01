import crypto from 'node:crypto';
import { APIError, Sandbox } from '@vercel/sandbox';
import type {
  BloodshotPollResponse,
  BloodshotStepKey,
  BloodshotStepSnapshot,
  BloodshotVideoMeta,
} from './bloodshot-types';

export type {
  BloodshotPollResponse,
  BloodshotStepKey,
  BloodshotStepSnapshot,
  BloodshotStepStatus,
  BloodshotVideoMeta,
} from './bloodshot-types';

const SANDBOX_NAME = 'bloodshot-test';
const SANDBOX_VCPUS = 4;
const SANDBOX_TIMEOUT_MS = 10 * 60 * 1000; // 10 minutes
const INSTALLER_URL = 'https://anoma.ly/release/bloodshot/cli/stable/install';

const RUN_DIR = '/tmp/bloodshot-run';
const WORK_DIR = `${RUN_DIR}/work`;
const BIN_DIR = `${RUN_DIR}/bin`;
const DATA_DIR = `${RUN_DIR}/data`;
const LOGS_DIR = `${RUN_DIR}/logs`;
const STATE_PATH = `${RUN_DIR}/state.json`;
const OUTPUT_MP4_PATH = `${WORK_DIR}/out.mp4`;
const ORCHESTRATOR_PATH = `${RUN_DIR}/orchestrator.mjs`;
const MAX_LOG_CHARS = 120_000;

const STEP_META: Record<BloodshotStepKey, { label: string; command: string; logPath: string }> = {
  apt: {
    label: '1. Install ffmpeg & Vulkan packages',
    command:
      'sudo apt-get update && sudo apt-get install -y ffmpeg libvulkan1 mesa-vulkan-drivers libglu1-mesa libexif12',
    logPath: `${LOGS_DIR}/apt.log`,
  },
  install: {
    label: '2. Install Bloodshot',
    command: `BLOODSHOT_INSTALL_DIR="${BIN_DIR}" curl -fsSL ${INSTALLER_URL} | sh`,
    logPath: `${LOGS_DIR}/install.log`,
  },
  version: {
    label: '3. Check bloodshot version',
    command: 'bloodshot version',
    logPath: `${LOGS_DIR}/version.log`,
  },
  demo: {
    label: '4. Render copper_relay demo',
    command: 'bloodshot demo copper_relay -o out.mp4',
    logPath: `${LOGS_DIR}/demo.log`,
  },
};

function createEmptySteps(): Record<BloodshotStepKey, BloodshotStepSnapshot> {
  return {
    apt: {
      key: 'apt',
      label: STEP_META.apt.label,
      command: STEP_META.apt.command,
      status: 'pending',
      logs: '',
    },
    install: {
      key: 'install',
      label: STEP_META.install.label,
      command: STEP_META.install.command,
      status: 'pending',
      logs: '',
    },
    version: {
      key: 'version',
      label: STEP_META.version.label,
      command: STEP_META.version.command,
      status: 'pending',
      logs: '',
    },
    demo: {
      key: 'demo',
      label: STEP_META.demo.label,
      command: STEP_META.demo.command,
      status: 'pending',
      logs: '',
    },
  };
}

interface SandboxStateJson {
  runId: string;
  cmdId?: string;
  status: 'running' | 'complete' | 'failed';
  startedAt: string;
  startedAtMs: number;
  finishedAtMs?: number;
  renderMs?: number;
  failedCommand?: string;
  exitCode?: number | null;
  error?: string;
  outMp4?: {
    sizeBytes: number;
    mp4Valid: boolean;
  };
  steps: Record<
    BloodshotStepKey,
    {
      status: 'pending' | 'running' | 'pass' | 'fail' | 'skipped';
      command: string;
      durationMs?: number;
      exitCode?: number | null;
      error?: string;
    }
  >;
}

function buildOrchestratorScript(runId: string, startedAt: string, startedAtMs: number): string {
  return `import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const RUN_ID = ${JSON.stringify(runId)};
const STARTED_AT = ${JSON.stringify(startedAt)};
const STARTED_AT_MS = ${JSON.stringify(startedAtMs)};
const RUN_DIR = ${JSON.stringify(RUN_DIR)};
const WORK_DIR = ${JSON.stringify(WORK_DIR)};
const BIN_DIR = ${JSON.stringify(BIN_DIR)};
const DATA_DIR = ${JSON.stringify(DATA_DIR)};
const LOGS_DIR = ${JSON.stringify(LOGS_DIR)};
const STATE_PATH = ${JSON.stringify(STATE_PATH)};
const OUTPUT_MP4_PATH = ${JSON.stringify(OUTPUT_MP4_PATH)};
const INSTALLER_URL = ${JSON.stringify(INSTALLER_URL)};

const STEPS = [
  {
    key: 'apt',
    command: 'sudo apt-get update && sudo apt-get install -y ffmpeg libvulkan1 mesa-vulkan-drivers libglu1-mesa libexif12',
    shellScript: 'set -e; sudo -n apt-get update && sudo -n DEBIAN_FRONTEND=noninteractive apt-get install -y ffmpeg libvulkan1 mesa-vulkan-drivers libglu1-mesa libexif12',
  },
  {
    key: 'install',
    command: 'BLOODSHOT_INSTALL_DIR="' + BIN_DIR + '" curl -fsSL ' + INSTALLER_URL + ' | sh',
    shellScript: 'set -eo pipefail; mkdir -p "$BLOODSHOT_INSTALL_DIR" "$XDG_DATA_HOME"; chmod 0700 "$RUN_DIR" "$BLOODSHOT_INSTALL_DIR" "$XDG_DATA_HOME"; curl -fsSL ' + INSTALLER_URL + ' | sh',
  },
  {
    key: 'version',
    command: 'bloodshot version',
    shellScript: 'set -e; bloodshot version',
  },
  {
    key: 'demo',
    command: 'bloodshot demo copper_relay -o out.mp4',
    shellScript: 'set -e; bloodshot demo copper_relay -o out.mp4',
  },
];

const state = {
  runId: RUN_ID,
  status: 'running',
  startedAt: STARTED_AT,
  startedAtMs: STARTED_AT_MS,
  steps: {
    apt: { status: 'pending', command: STEPS[0].command },
    install: { status: 'pending', command: STEPS[1].command },
    version: { status: 'pending', command: STEPS[2].command },
    demo: { status: 'pending', command: STEPS[3].command },
  },
};

function writeState() {
  const tmp = STATE_PATH + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
  fs.renameSync(tmp, STATE_PATH);
}

function isValidMp4(filePath) {
  try {
    const fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(16);
    const bytesRead = fs.readSync(fd, buf, 0, 16, 0);
    fs.closeSync(fd);
    if (bytesRead < 8) return false;
    return buf.toString('ascii', 4, 8) === 'ftyp';
  } catch {
    return false;
  }
}

function runShellStep(step) {
  return new Promise((resolve) => {
    const started = Date.now();
    const logPath = path.join(LOGS_DIR, step.key + '.log');
    const logStream = fs.createWriteStream(logPath, { flags: 'w' });
    let tail = '';
    const appendTail = (text) => {
      tail = (tail + text).slice(-12000);
    };

    const child = spawn('bash', ['-lc', step.shellScript], {
      cwd: WORK_DIR,
      env: {
        ...process.env,
        RUN_DIR,
        BLOODSHOT_INSTALL_DIR: BIN_DIR,
        XDG_DATA_HOME: DATA_DIR,
        PATH: BIN_DIR + ':' + (process.env.PATH || '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    child.stdout.on('data', (chunk) => {
      const s = chunk.toString('utf8');
      logStream.write(s);
      appendTail(s);
    });

    child.stderr.on('data', (chunk) => {
      const s = chunk.toString('utf8');
      logStream.write(s);
      appendTail(s);
    });

    child.on('error', (err) => {
      const msg = err.message || String(err);
      logStream.write('\\n' + msg + '\\n');
      appendTail('\\n' + msg);
      logStream.end(() => {
        resolve({ exitCode: null, durationMs: Date.now() - started, tail: tail.trim() });
      });
    });

    child.on('close', (code) => {
      logStream.end(() => {
        resolve({ exitCode: code, durationMs: Date.now() - started, tail: tail.trim() });
      });
    });
  });
}

async function main() {
  fs.mkdirSync(WORK_DIR, { recursive: true });
  fs.mkdirSync(BIN_DIR, { recursive: true, mode: 0o700 });
  fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
  fs.mkdirSync(LOGS_DIR, { recursive: true });
  for (const s of STEPS) {
    fs.writeFileSync(path.join(LOGS_DIR, s.key + '.log'), '');
  }
  writeState();

  for (let i = 0; i < STEPS.length; i += 1) {
    const step = STEPS[i];
    state.steps[step.key].status = 'running';
    writeState();

    const res = await runShellStep(step);
    state.steps[step.key].durationMs = res.durationMs;
    state.steps[step.key].exitCode = res.exitCode;

    if (step.key === 'demo') {
      state.renderMs = res.durationMs;
    }

    let stepError = null;
    if (res.exitCode !== 0) {
      stepError = res.tail || ('Command exited with code ' + res.exitCode);
    } else if (step.key === 'install' && !fs.existsSync(path.join(BIN_DIR, 'bloodshot'))) {
      stepError = 'Installer finished with exit 0, but ' + path.join(BIN_DIR, 'bloodshot') + ' was not found.';
    } else if (step.key === 'demo') {
      if (!fs.existsSync(OUTPUT_MP4_PATH)) {
        stepError = 'bloodshot exited 0, but out.mp4 was not created.';
      } else {
        const stat = fs.statSync(OUTPUT_MP4_PATH);
        const mp4Valid = isValidMp4(OUTPUT_MP4_PATH);
        if (stat.size <= 0) {
          stepError = 'out.mp4 was created but is empty (0 bytes).';
        } else if (!mp4Valid) {
          stepError = 'out.mp4 (' + stat.size + ' bytes) does not have a valid MP4 ftyp header.';
        } else {
          state.outMp4 = { sizeBytes: stat.size, mp4Valid: true };
        }
      }
    }

    if (stepError) {
      state.steps[step.key].status = 'fail';
      state.steps[step.key].error = stepError;
      for (let j = i + 1; j < STEPS.length; j += 1) {
        state.steps[STEPS[j].key].status = 'skipped';
      }
      state.status = 'failed';
      state.finishedAtMs = Date.now();
      state.failedCommand = step.command;
      state.exitCode = res.exitCode ?? 1;
      state.error = stepError;
      writeState();
      process.exit(1);
    }

    state.steps[step.key].status = 'pass';
    writeState();
  }

  state.status = 'complete';
  state.finishedAtMs = Date.now();
  writeState();
  process.exit(0);
}

main().catch((err) => {
  state.status = 'failed';
  state.finishedAtMs = Date.now();
  state.error = err && err.stack ? err.stack : String(err);
  writeState();
  process.exit(1);
});
`;
}

function isNotFoundSandboxError(err: unknown): boolean {
  if (err instanceof APIError) {
    return err.response.status === 404;
  }
  const msg = err instanceof Error ? err.message : String(err);
  return /\b404\b|not_found|not found/i.test(msg);
}

function formatSandboxError(err: unknown): string {
  if (err instanceof APIError) {
    const jsonErr = (err.json as { error?: { message?: string; code?: string } } | undefined)
      ?.error;
    if (jsonErr?.message) {
      return `${jsonErr.message}${jsonErr.code ? ` (${jsonErr.code})` : ''}`;
    }
    return err.text || err.message;
  }
  return err instanceof Error ? err.message : String(err);
}

async function readSandboxTextSafe(sandbox: Sandbox, filePath: string): Promise<string | null> {
  try {
    const buf = await sandbox.readFileToBuffer({ path: filePath });
    if (!buf) return null;
    const text = buf.toString('utf8');
    if (text.length > MAX_LOG_CHARS) {
      return `...[earlier output truncated]\n${text.slice(-MAX_LOG_CHARS)}`;
    }
    return text;
  } catch {
    return null;
  }
}

async function stopSandboxQuietly(sandbox: Sandbox): Promise<boolean> {
  try {
    await sandbox.stop();
    return true;
  } catch {
    return false;
  }
}

export async function startBloodshotSandboxTest(): Promise<BloodshotPollResponse> {
  let existing: Sandbox | null = null;
  try {
    existing = await Sandbox.get({ name: SANDBOX_NAME, resume: false });
  } catch (err) {
    if (!isNotFoundSandboxError(err)) {
      throw new Error(`Failed checking existing Vercel Sandbox: ${formatSandboxError(err)}`);
    }
  }

  if (existing) {
    if (existing.status === 'running') {
      const stateRaw = await readSandboxTextSafe(existing, STATE_PATH);
      if (stateRaw) {
        try {
          const parsed = JSON.parse(stateRaw) as SandboxStateJson;
          if (parsed.status === 'running') {
            throw Object.assign(
              new Error('A Bloodshot test is already running inside the Vercel Sandbox.'),
              { statusCode: 409 }
            );
          }
        } catch (err) {
          if ((err as { statusCode?: number }).statusCode === 409) throw err;
        }
      } else {
        throw Object.assign(
          new Error('A Bloodshot test sandbox is currently active. Wait or stop it first.'),
          { statusCode: 409 }
        );
      }
      await stopSandboxQuietly(existing);
    }

    if (existing.status === 'stopping') {
      for (let attempt = 0; attempt < 10; attempt += 1) {
        await new Promise((r) => setTimeout(r, 500));
        try {
          existing = await Sandbox.get({ name: SANDBOX_NAME, resume: false });
          if (existing.status !== 'stopping') break;
        } catch (err) {
          if (isNotFoundSandboxError(err)) {
            existing = null;
            break;
          }
        }
      }
      if (existing && existing.status === 'stopping') {
        throw Object.assign(
          new Error('Previous "bloodshot-test" sandbox is still stopping. Please retry in a few seconds.'),
          { statusCode: 409 }
        );
      }
    }

    if (existing) {
      try {
        await existing.delete();
      } catch (err) {
        if (!isNotFoundSandboxError(err)) {
          throw new Error(`Failed clearing previous sandbox "${SANDBOX_NAME}": ${formatSandboxError(err)}`);
        }
      }
    }
  }

  const runId = crypto.randomUUID();
  const startedAtMs = Date.now();
  const startedAt = new Date(startedAtMs).toISOString();

  const sandbox = await Sandbox.create({
    name: SANDBOX_NAME,
    resources: { vcpus: SANDBOX_VCPUS },
    timeout: SANDBOX_TIMEOUT_MS,
    persistent: false,
  });

  try {
    await sandbox.mkDir(RUN_DIR);
    await sandbox.mkDir(WORK_DIR);
    await sandbox.mkDir(LOGS_DIR);

    const initialState: SandboxStateJson = {
      runId,
      status: 'running',
      startedAt,
      startedAtMs,
      steps: {
        apt: { status: 'running', command: STEP_META.apt.command },
        install: { status: 'pending', command: STEP_META.install.command },
        version: { status: 'pending', command: STEP_META.version.command },
        demo: { status: 'pending', command: STEP_META.demo.command },
      },
    };

    const orchestratorCode = buildOrchestratorScript(runId, startedAt, startedAtMs);

    await sandbox.writeFiles([
      { path: ORCHESTRATOR_PATH, content: Buffer.from(orchestratorCode, 'utf8'), mode: 0o700 },
      { path: STATE_PATH, content: Buffer.from(JSON.stringify(initialState, null, 2), 'utf8') },
    ]);

    const cmd = await sandbox.runCommand({
      cmd: 'node',
      args: [ORCHESTRATOR_PATH],
      cwd: WORK_DIR,
      detached: true,
    });

    const steps = createEmptySteps();
    steps.apt.status = 'running';

    return {
      runId,
      cmdId: cmd.cmdId,
      sandboxName: SANDBOX_NAME,
      sandboxStatus: sandbox.status,
      status: 'running',
      startedAt,
      totalMs: Date.now() - startedAtMs,
      steps,
    };
  } catch (err) {
    await stopSandboxQuietly(sandbox);
    throw new Error(`Failed starting Bloodshot test inside sandbox: ${formatSandboxError(err)}`);
  }
}

export async function pollBloodshotSandboxTest(params: {
  runId: string;
  cmdId?: string;
}): Promise<BloodshotPollResponse> {
  let sandbox: Sandbox;
  try {
    sandbox = await Sandbox.get({ name: SANDBOX_NAME, resume: false });
  } catch (err) {
    throw Object.assign(
      new Error(`Could not connect to sandbox "${SANDBOX_NAME}": ${formatSandboxError(err)}`),
      { statusCode: isNotFoundSandboxError(err) ? 404 : 500 }
    );
  }

  const [stateRaw, aptLog, installLog, versionLog, demoLog] = await Promise.all([
    readSandboxTextSafe(sandbox, STATE_PATH),
    readSandboxTextSafe(sandbox, STEP_META.apt.logPath),
    readSandboxTextSafe(sandbox, STEP_META.install.logPath),
    readSandboxTextSafe(sandbox, STEP_META.version.logPath),
    readSandboxTextSafe(sandbox, STEP_META.demo.logPath),
  ]);

  const logsByStep: Record<BloodshotStepKey, string> = {
    apt: aptLog ?? '',
    install: installLog ?? '',
    version: versionLog ?? '',
    demo: demoLog ?? '',
  };

  let parsed: SandboxStateJson | null = null;
  if (stateRaw) {
    try {
      parsed = JSON.parse(stateRaw) as SandboxStateJson;
    } catch {
      parsed = null;
    }
  }

  if (parsed && parsed.runId !== params.runId) {
    throw Object.assign(
      new Error(`Run ID mismatch (sandbox is running "${parsed.runId}").`),
      { statusCode: 409 }
    );
  }

  const steps = createEmptySteps();
  if (parsed) {
    for (const key of ['apt', 'install', 'version', 'demo'] as BloodshotStepKey[]) {
      const s = parsed.steps?.[key];
      if (s) {
        steps[key] = {
          key,
          label: STEP_META[key].label,
          command: s.command || STEP_META[key].command,
          status: s.status,
          durationMs: s.durationMs,
          exitCode: s.exitCode,
          error: s.error,
          logs: logsByStep[key],
        };
      }
    }
  } else {
    for (const key of ['apt', 'install', 'version', 'demo'] as BloodshotStepKey[]) {
      steps[key].logs = logsByStep[key];
    }
  }

  let status: 'running' | 'complete' | 'failed' = parsed?.status ?? 'running';
  let error = parsed?.error;
  let failedCommand = parsed?.failedCommand;
  let exitCode = parsed?.exitCode;

  // Detect unexpected command termination or sandbox termination if state.json wasn't finalized
  if (status === 'running') {
    if (sandbox.status !== 'running') {
      status = 'failed';
      error = `Sandbox "${SANDBOX_NAME}" stopped unexpectedly with status "${sandbox.status}".`;
    } else if (params.cmdId) {
      try {
        const cmd = await sandbox.getCommand(params.cmdId);
        if (cmd.exitCode !== null && cmd.exitCode !== 0) {
          const cmdOut = await cmd.output('both').catch(() => '');
          status = 'failed';
          exitCode = cmd.exitCode;
          error = cmdOut.trim() || `Sandbox runner exited unexpectedly with code ${cmd.exitCode}.`;
        }
      } catch {
        // ignore transient command lookup errors while running
      }
    }
  }

  let sandboxStopped = false;
  if (status === 'failed') {
    sandboxStopped = await stopSandboxQuietly(sandbox);
  }

  let video: BloodshotVideoMeta | undefined;
  if (status === 'complete' && parsed?.outMp4?.mp4Valid) {
    video = {
      runId: parsed.runId,
      videoUrl: `/api/bloodshot-test/video/${encodeURIComponent(parsed.runId)}`,
      fileName: 'out.mp4',
      sizeBytes: parsed.outMp4.sizeBytes,
      renderMs: parsed.renderMs ?? 0,
      mp4Valid: true,
    };
  } else if (status === 'complete') {
    status = 'failed';
    error = 'All steps exited 0, but verified out.mp4 metadata was missing.';
    sandboxStopped = await stopSandboxQuietly(sandbox);
  }

  const startedAtMs = parsed?.startedAtMs ?? Date.now();
  const totalMs =
    parsed?.finishedAtMs !== undefined
      ? Math.max(0, parsed.finishedAtMs - startedAtMs)
      : Math.max(0, Date.now() - startedAtMs);

  return {
    runId: parsed?.runId ?? params.runId,
    cmdId: params.cmdId,
    sandboxName: SANDBOX_NAME,
    sandboxStatus: sandboxStopped ? 'stopped' : sandbox.status,
    status,
    startedAt: parsed?.startedAt ?? new Date(startedAtMs).toISOString(),
    totalMs,
    renderMs: parsed?.renderMs,
    steps,
    failedCommand,
    exitCode,
    error,
    video,
    sandboxStopped,
  };
}

export async function stopBloodshotSandbox(): Promise<{ stopped: boolean }> {
  try {
    const sandbox = await Sandbox.get({ name: SANDBOX_NAME, resume: false });
    if (sandbox.status === 'running') {
      await sandbox.stop();
    }
    return { stopped: true };
  } catch (err) {
    if (isNotFoundSandboxError(err)) {
      return { stopped: true };
    }
    throw new Error(`Failed stopping sandbox "${SANDBOX_NAME}": ${formatSandboxError(err)}`);
  }
}

export async function readBloodshotSandboxVideo(runId: string): Promise<{
  buffer: Buffer;
  sizeBytes: number;
} | null> {
  if (!/^[a-zA-Z0-9-]+$/.test(runId)) return null;

  let sandbox: Sandbox;
  try {
    sandbox = await Sandbox.get({ name: SANDBOX_NAME, resume: false });
  } catch {
    return null;
  }

  const stateRaw = await readSandboxTextSafe(sandbox, STATE_PATH);
  if (stateRaw) {
    try {
      const parsed = JSON.parse(stateRaw) as SandboxStateJson;
      if (parsed.runId !== runId) {
        return null;
      }
    } catch {
      return null;
    }
  }

  let buf: Buffer | null = null;
  try {
    buf = await sandbox.readFileToBuffer({ path: OUTPUT_MP4_PATH });
  } catch {
    return null;
  }

  if (!buf || buf.byteLength < 8) return null;
  if (buf.subarray(4, 8).toString('ascii') !== 'ftyp') {
    return null;
  }

  return {
    buffer: buf,
    sizeBytes: buf.byteLength,
  };
}
