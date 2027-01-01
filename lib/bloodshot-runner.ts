import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export type BloodshotStepKey = 'environment' | 'install' | 'run' | 'verify';
export type BloodshotStepStatus = 'pending' | 'running' | 'pass' | 'fail' | 'skipped';

export interface BloodshotVideoMeta {
  runId: string;
  videoUrl: string;
  fileName: string;
  sizeBytes: number;
  renderMs: number;
  mp4Valid: boolean;
}

export type BloodshotStreamEvent =
  | { type: 'run_start'; runId: string; startedAt: string; tmpDir: string }
  | { type: 'step_start'; step: BloodshotStepKey; label: string; command?: string; timeoutMs: number }
  | { type: 'step_log'; step: BloodshotStepKey; stream: 'stdout' | 'stderr' | 'info'; text: string }
  | {
      type: 'step_end';
      step: BloodshotStepKey;
      status: BloodshotStepStatus;
      durationMs: number;
      command?: string;
      exitCode: number | null;
      timedOut?: boolean;
      error?: string;
      missing?: string[];
    }
  | { type: 'video_ready'; video: BloodshotVideoMeta }
  | {
      type: 'run_end';
      runId: string;
      ok: boolean;
      totalMs: number;
      error?: string;
      failedCommand?: string;
      exitCode?: number | null;
      missing?: string[];
      video?: BloodshotVideoMeta;
    };

interface StoredVideo {
  runId: string;
  tmpDir: string;
  videoPath: string;
  sizeBytes: number;
  renderMs: number;
  createdAt: number;
}

const INSTALLER_URL = 'https://anoma.ly/release/bloodshot/cli/stable/install';

const TOTAL_TIMEOUT_MS = 280_000;

const TIMEOUTS = {
  environment: 20_000,
  installDownload: 60_000,
  installRun: 150_000,
  version: 20_000,
  demo: 240_000,
  verify: 10_000,
} as const;

const MAX_STORED_VIDEOS = 3;
const MAX_CAPTURED_CHARS = 120_000;

// Survive dev module reloads while enforcing strictly one concurrent run
const globalState = globalThis as typeof globalThis & {
  __bloodshotRunning?: boolean;
  __bloodshotVideos?: Map<string, StoredVideo>;
};

if (!globalState.__bloodshotVideos) {
  globalState.__bloodshotVideos = new Map<string, StoredVideo>();
}

const videosMap = globalState.__bloodshotVideos;

export function isBloodshotTestRunning(): boolean {
  return Boolean(globalState.__bloodshotRunning);
}

export function getStoredBloodshotVideo(runId: string): StoredVideo | null {
  if (!/^[a-zA-Z0-9-]+$/.test(runId)) return null;
  const entry = videosMap.get(runId);
  if (!entry) return null;

  const baseDir = path.resolve(os.tmpdir());
  const resolved = path.resolve(entry.videoPath);
  if (!resolved.startsWith(baseDir + path.sep)) return null;
  if (!fs.existsSync(resolved)) return null;
  return entry;
}

function pruneOldVideos(): void {
  if (videosMap.size <= MAX_STORED_VIDEOS) return;
  const sorted = [...videosMap.values()].sort((a, b) => a.createdAt - b.createdAt);
  while (sorted.length > MAX_STORED_VIDEOS) {
    const oldest = sorted.shift();
    if (!oldest) break;
    videosMap.delete(oldest.runId);
    try {
      fs.rmSync(oldest.tmpDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup failures
    }
  }
}

interface ExecResult {
  command: string;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  aborted: boolean;
  stdout: string;
  stderr: string;
  durationMs: number;
  spawnError?: string;
}

function appendCapped(current: string, chunk: string): string {
  if (current.length >= MAX_CAPTURED_CHARS) return current;
  const remaining = MAX_CAPTURED_CHARS - current.length;
  return current + (chunk.length > remaining ? chunk.slice(0, remaining) + '\n...[output truncated]' : chunk);
}

function runCommandStreaming(options: {
  cmd: string;
  args: string[];
  displayCommand: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs: number;
  timeoutMessage?: string;
  abortSignal?: AbortSignal;
  onLog: (stream: 'stdout' | 'stderr', text: string) => void;
}): Promise<ExecResult> {
  const started = Date.now();
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let child: ChildProcess | null = null;
    let timer: NodeJS.Timeout | null = null;

    const killChild = () => {
      if (!child || !child.pid) return;
      try {
        // Kill entire process group when detached
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
      }
    };

    const finish = (
      exitCode: number | null,
      signal: NodeJS.Signals | null,
      spawnError?: string
    ) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (options.abortSignal) {
        options.abortSignal.removeEventListener('abort', onAbort);
      }
      resolve({
        command: options.displayCommand,
        exitCode,
        signal,
        timedOut,
        aborted,
        stdout,
        stderr,
        durationMs: Date.now() - started,
        spawnError,
      });
    };

    const onAbort = () => {
      aborted = true;
      killChild();
      finish(null, 'SIGKILL', 'Client disconnected; process terminated.');
    };

    if (options.abortSignal?.aborted) {
      aborted = true;
      finish(null, null, 'Request aborted before command started.');
      return;
    }

    try {
      child = spawn(options.cmd, options.args, {
        cwd: options.cwd,
        env: options.env ?? process.env,
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      options.onLog('stderr', msg + '\n');
      finish(null, null, msg);
      return;
    }

    timer = setTimeout(() => {
      timedOut = true;
      options.onLog(
        'stderr',
        options.timeoutMessage ??
          `\n[timeout] Command exceeded ${Math.round(options.timeoutMs / 1000)}s and was terminated.\n`
      );
      killChild();
    }, options.timeoutMs);

    if (options.abortSignal) {
      options.abortSignal.addEventListener('abort', onAbort, { once: true });
    }

    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      stdout = appendCapped(stdout, chunk);
      options.onLog('stdout', chunk);
    });

    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      stderr = appendCapped(stderr, chunk);
      options.onLog('stderr', chunk);
    });

    child.on('error', (err) => {
      const msg = err.message || String(err);
      stderr = appendCapped(stderr, msg + '\n');
      options.onLog('stderr', msg + '\n');
      finish(null, null, msg);
    });

    child.on('close', (code, signal) => {
      finish(code, signal);
    });
  });
}

function detectEnvMissing(output: string): string[] {
  const missing: string[] = [];
  if (/Platform:\s*(?!Linux x86_64)/i.test(output)) {
    const match = output.match(/Platform:\s*([^\n]+)/i);
    missing.push(`Bloodshot prebuilt CLI supports Linux x86_64 (detected: ${match?.[1]?.trim() ?? 'unknown'}).`);
  }
  if (/avx2:\s*NO/i.test(output)) missing.push('CPU flag avx2 (required for x86-64-v3)');
  if (/bmi2:\s*NO/i.test(output)) missing.push('CPU flag bmi2 (required for x86-64-v3)');
  if (/glibc_ok:\s*NO/i.test(output)) missing.push('glibc 2.27+');
  if (/user_id:\s*0\b/.test(output)) {
    missing.push('Non-root user (official Bloodshot install script refuses root / uid 0)');
  }
  if (/tool_curl:\s*MISSING/i.test(output)) missing.push('curl (required by installer)');
  if (/tool_jq:\s*MISSING/i.test(output)) missing.push('jq (required by installer)');
  if (/tool_tar:\s*MISSING/i.test(output)) missing.push('tar (required by installer)');
  if (/tool_openssl:\s*MISSING/i.test(output)) missing.push('openssl (required by installer on Linux)');
  if (/ffmpeg:\s*MISSING/i.test(output)) missing.push('ffmpeg (not found in PATH)');
  if (/libvulkan:\s*MISSING/i.test(output)) missing.push('libvulkan.so.1 (Vulkan loader / driver)');
  return missing;
}

function detectFailureMissing(combinedOutput: string): string[] {
  const items: string[] = [];
  if (/not root|Install Bloodshot as your user/i.test(combinedOutput)) {
    items.push('Non-root execution user (official installer rejects uid 0 / root).');
  }
  const reqMatch = combinedOutput.match(/Bloodshot installation requires ([A-Za-z0-9._-]+)\./);
  if (reqMatch?.[1]) {
    items.push(`Installer dependency: ${reqMatch[1]}`);
  }
  if (/supports Linux x86_64 and macOS arm64/i.test(combinedOutput)) {
    items.push('Supported OS/architecture (Linux x86_64 or macOS arm64).');
  }
  if (/world-writable directory/i.test(combinedOutput)) {
    items.push('User-owned non-world-writable install directory (chmod 0700).');
  }
  const soMatches = combinedOutput.match(/error while loading shared libraries:\s*([^:\n]+)/gi);
  if (soMatches) {
    for (const m of soMatches) {
      const lib = m.replace(/error while loading shared libraries:\s*/i, '').trim();
      if (lib && !items.includes(`Shared library: ${lib}`)) {
        items.push(`Shared library: ${lib}`);
      }
    }
  }
  if (/GLIBC_[\d.]+['"]? not found/i.test(combinedOutput)) {
    items.push('Newer glibc version required by binary.');
  }
  if (/illegal instruction/i.test(combinedOutput)) {
    items.push('CPU instruction set support (x86-64-v3: AVX2/BMI2).');
  }
  if (/libvulkan|vulkan/i.test(combinedOutput) && /not found|missing|failed|unavailable/i.test(combinedOutput)) {
    items.push('Vulkan loader / ICD driver (e.g. libvulkan.so.1 / mesa-vulkan-drivers).');
  }
  if (/ffmpeg/i.test(combinedOutput) && /not found|missing|failed|error/i.test(combinedOutput)) {
    items.push('FFmpeg runtime libraries / executable.');
  }
  return items;
}

function isValidMp4File(filePath: string): boolean {
  try {
    const fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(16);
    const bytesRead = fs.readSync(fd, buf, 0, 16, 0);
    fs.closeSync(fd);
    if (bytesRead < 8) return false;
    // Standard ISO BMFF / MP4 box header has 'ftyp' at bytes 4..7
    return buf.toString('ascii', 4, 8) === 'ftyp';
  } catch {
    return false;
  }
}

export async function runBloodshotRuntimeTest(
  emit: (event: BloodshotStreamEvent) => void,
  abortSignal?: AbortSignal
): Promise<void> {
  if (globalState.__bloodshotRunning) {
    throw new Error('A Bloodshot test is already running.');
  }

  globalState.__bloodshotRunning = true;
  const runId = crypto.randomUUID();
  const totalStart = Date.now();
  const totalDeadline = totalStart + TOTAL_TIMEOUT_MS;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bloodshot-test-'));
  const installDir = path.join(tmpDir, 'bin');
  const dataHome = path.join(tmpDir, 'data');
  const homeDir = path.join(tmpDir, 'home');
  const workDir = path.join(tmpDir, 'work');
  const installerPath = path.join(tmpDir, 'install.sh');
  const outputMp4 = path.join(workDir, 'out.mp4');

  let keepTempDir = false;

  const getRemainingMs = () => Math.max(0, totalDeadline - Date.now());
  const makeTotalTimeoutMsg = () =>
    `Bloodshot test exceeded the ${TOTAL_TIMEOUT_MS / 1000}s total time limit and was stopped.`;

  const failRun = (
    error: string,
    failedCommand?: string,
    exitCode?: number | null,
    missing?: string[]
  ) => {
    emit({
      type: 'run_end',
      runId,
      ok: false,
      totalMs: Date.now() - totalStart,
      error,
      failedCommand,
      exitCode: exitCode ?? null,
      missing,
    });
  };

  try {
    fs.chmodSync(tmpDir, 0o700);
    for (const d of [installDir, dataHome, homeDir, workDir]) {
      fs.mkdirSync(d, { mode: 0o700 });
      fs.chmodSync(d, 0o700);
    }

    emit({
      type: 'run_start',
      runId,
      startedAt: new Date().toISOString(),
      tmpDir,
    });

    // STEP 1: Environment check
    const envScript = `
set -u
echo "=== User & OS ==="
echo "user_id: $(id -u 2>/dev/null || echo unknown)"
echo "user: $(id -un 2>/dev/null || echo unknown)"
echo "Platform: $(uname -s 2>/dev/null || echo unknown) $(uname -m 2>/dev/null || echo unknown)"
uname -a 2>/dev/null || true
if [ -r /etc/os-release ]; then
  . /etc/os-release 2>/dev/null || true
  echo "distro: \${PRETTY_NAME:-unknown}"
fi

echo ""
echo "=== CPU flags (avx2, bmi2) ==="
if [ -r /proc/cpuinfo ]; then
  flags="$(grep -m1 '^flags' /proc/cpuinfo | cut -d: -f2 || true)"
  echo "avx2: $(printf '%s' "$flags" | grep -qw avx2 && echo YES || echo NO)"
  echo "bmi2: $(printf '%s' "$flags" | grep -qw bmi2 && echo YES || echo NO)"
  echo "cores: $(nproc 2>/dev/null || echo unknown)"
else
  echo "avx2: UNKNOWN (/proc/cpuinfo unavailable)"
  echo "bmi2: UNKNOWN (/proc/cpuinfo unavailable)"
fi

echo ""
echo "=== glibc ==="
if command -v ldd >/dev/null 2>&1; then
  glibc_line="$(ldd --version 2>&1 | head -n1 || true)"
  echo "$glibc_line"
  glibc_ver="$(printf '%s' "$glibc_line" | grep -Eo '[0-9]+\\.[0-9]+' | tail -n1 || true)"
  if [ -n "$glibc_ver" ]; then
    awk -v v="$glibc_ver" 'BEGIN { exit (v + 0 >= 2.27 ? 0 : 1) }' && echo "glibc_ok: YES ($glibc_ver >= 2.27)" || echo "glibc_ok: NO ($glibc_ver < 2.27)"
  else
    echo "glibc_ok: UNKNOWN"
  fi
else
  echo "ldd: MISSING"
  echo "glibc_ok: UNKNOWN"
fi

echo ""
echo "=== RAM & Free Disk ==="
if command -v free >/dev/null 2>&1; then
  free -h 2>/dev/null || true
elif [ -r /proc/meminfo ]; then
  grep -E 'MemTotal|MemAvailable' /proc/meminfo || true
fi
df -h "$1" 2>/dev/null || df -h /tmp 2>/dev/null || true

echo ""
echo "=== Vulkan / GPU ==="
if ls /dev/dri 2>/dev/null | head -n 10; then
  echo "dri_devices: present"
else
  echo "dri_devices: none (/dev/dri not present)"
fi
if command -v ldconfig >/dev/null 2>&1 && ldconfig -p 2>/dev/null | grep -q 'libvulkan\\.so\\.1'; then
  echo "libvulkan: FOUND"
  ldconfig -p 2>/dev/null | grep 'libvulkan\\.so\\.1' | head -n 3
elif [ -e /usr/lib/x86_64-linux-gnu/libvulkan.so.1 ] || [ -e /usr/lib64/libvulkan.so.1 ] || [ -e /usr/lib/libvulkan.so.1 ]; then
  echo "libvulkan: FOUND"
else
  echo "libvulkan: MISSING"
fi
if command -v vulkaninfo >/dev/null 2>&1; then
  vulkaninfo --summary 2>&1 | head -n 25 || true
else
  echo "vulkaninfo: not installed"
fi
if command -v nvidia-smi >/dev/null 2>&1; then
  nvidia-smi --query-gpu=name,driver_version,memory.total --format=csv,noheader 2>&1 | head -n 5 || true
fi

echo ""
echo "=== ffmpeg ==="
if command -v ffmpeg >/dev/null 2>&1; then
  ffmpeg -version 2>&1 | head -n 2 || true
else
  echo "ffmpeg: MISSING"
fi

echo ""
echo "=== Installer Prerequisites (per install.sh) ==="
for t in curl jq tar openssl; do
  if command -v "$t" >/dev/null 2>&1; then
    echo "tool_$t: OK ($(command -v "$t"))"
  else
    echo "tool_$t: MISSING"
  fi
done
`.trim();

    const envRemaining = getRemainingMs();
    const envStepTimeout = Math.min(TIMEOUTS.environment, envRemaining);
    const envUsesTotalCap = envRemaining <= TIMEOUTS.environment;

    emit({
      type: 'step_start',
      step: 'environment',
      label: 'Environment check',
      command: 'probe OS, arch, CPU flags, glibc, RAM, disk, Vulkan/GPU, ffmpeg',
      timeoutMs: envStepTimeout,
    });

    const envRes = await runCommandStreaming({
      cmd: 'sh',
      args: ['-c', envScript, '--', tmpDir],
      displayCommand: 'environment probe (uname, /proc/cpuinfo, ldd, free, df, Vulkan/GPU, ffmpeg)',
      cwd: tmpDir,
      timeoutMs: Math.max(1, envStepTimeout),
      timeoutMessage: envUsesTotalCap
        ? `\n[timeout] ${makeTotalTimeoutMsg()}\n`
        : undefined,
      abortSignal,
      onLog: (stream, text) => emit({ type: 'step_log', step: 'environment', stream, text }),
    });

    const envMissing = detectEnvMissing(envRes.stdout + '\n' + envRes.stderr);

    if (envRes.exitCode !== 0 || envRes.timedOut || envRes.aborted) {
      const errMsg = envRes.timedOut
        ? envUsesTotalCap || getRemainingMs() === 0
          ? makeTotalTimeoutMsg()
          : `Environment probe timed out after ${Math.round(envStepTimeout / 1000)}s.`
        : envRes.spawnError || `Environment probe exited with code ${envRes.exitCode}.`;
      emit({
        type: 'step_end',
        step: 'environment',
        status: 'fail',
        durationMs: envRes.durationMs,
        command: envRes.command,
        exitCode: envRes.exitCode,
        timedOut: envRes.timedOut,
        error: errMsg,
        missing: envMissing,
      });
      failRun(errMsg, envRes.command, envRes.exitCode, envMissing);
      return;
    }

    emit({
      type: 'step_end',
      step: 'environment',
      status: 'pass',
      durationMs: envRes.durationMs,
      command: envRes.command,
      exitCode: envRes.exitCode,
      missing: envMissing.length > 0 ? envMissing : undefined,
    });

    // STEP 2: Install Bloodshot into private writable temp folder using official installer
    const installDisplayCmd = `curl -fsSL ${INSTALLER_URL} -o install.sh && BLOODSHOT_INSTALL_DIR="${installDir}" XDG_DATA_HOME="${dataHome}" sh install.sh`;
    const dlRemaining = getRemainingMs();
    emit({
      type: 'step_start',
      step: 'install',
      label: 'Install Bloodshot',
      command: installDisplayCmd,
      timeoutMs: Math.min(TIMEOUTS.installDownload + TIMEOUTS.installRun, dlRemaining),
    });

    if (dlRemaining <= 0) {
      const errMsg = makeTotalTimeoutMsg();
      emit({
        type: 'step_end',
        step: 'install',
        status: 'fail',
        durationMs: 0,
        command: installDisplayCmd,
        exitCode: null,
        timedOut: true,
        error: errMsg,
      });
      failRun(errMsg, installDisplayCmd, null);
      return;
    }

    emit({
      type: 'step_log',
      step: 'install',
      stream: 'info',
      text: `Install folder: ${installDir}\nData folder: ${dataHome}\nDownloading ${INSTALLER_URL}\n`,
    });

    const dlStepTimeout = Math.min(TIMEOUTS.installDownload, dlRemaining);
    const dlUsesTotalCap = dlRemaining <= TIMEOUTS.installDownload;

    const dlRes = await runCommandStreaming({
      cmd: 'curl',
      args: [
        '-fsSL',
        '--proto',
        '=https',
        '--proto-redir',
        '=https',
        '--connect-timeout',
        '15',
        '--max-time',
        String(Math.max(1, Math.min(55, Math.floor(dlStepTimeout / 1000)))),
        INSTALLER_URL,
        '-o',
        installerPath,
      ],
      displayCommand: `curl -fsSL ${INSTALLER_URL} -o ${installerPath}`,
      cwd: tmpDir,
      timeoutMs: dlStepTimeout,
      timeoutMessage: dlUsesTotalCap
        ? `\n[timeout] ${makeTotalTimeoutMsg()}\n`
        : undefined,
      abortSignal,
      onLog: (stream, text) => emit({ type: 'step_log', step: 'install', stream, text }),
    });

    if (dlRes.exitCode !== 0 || dlRes.timedOut || dlRes.aborted || !fs.existsSync(installerPath)) {
      const combined = `${dlRes.stdout}\n${dlRes.stderr}\n${dlRes.spawnError ?? ''}`.trim();
      const missing = detectFailureMissing(combined);
      if (dlRes.spawnError?.includes('ENOENT')) {
        missing.push('curl executable');
      }
      const errMsg = dlRes.timedOut
        ? dlUsesTotalCap || getRemainingMs() === 0
          ? makeTotalTimeoutMsg()
          : `Downloading Bloodshot installer timed out after ${Math.round(dlStepTimeout / 1000)}s.`
        : combined || `Download failed with exit code ${dlRes.exitCode}.`;
      emit({
        type: 'step_end',
        step: 'install',
        status: 'fail',
        durationMs: dlRes.durationMs,
        command: dlRes.command,
        exitCode: dlRes.exitCode,
        timedOut: dlRes.timedOut,
        error: errMsg,
        missing,
      });
      failRun(errMsg, dlRes.command, dlRes.exitCode, missing);
      return;
    }

    const instRemaining = getRemainingMs();
    if (instRemaining <= 0) {
      const errMsg = makeTotalTimeoutMsg();
      emit({
        type: 'step_end',
        step: 'install',
        status: 'fail',
        durationMs: dlRes.durationMs,
        command: installDisplayCmd,
        exitCode: null,
        timedOut: true,
        error: errMsg,
      });
      failRun(errMsg, installDisplayCmd, null);
      return;
    }

    const instStepTimeout = Math.min(TIMEOUTS.installRun, instRemaining);
    const instUsesTotalCap = instRemaining <= TIMEOUTS.installRun;

    emit({
      type: 'step_log',
      step: 'install',
      stream: 'info',
      text: `Running official installer (BLOODSHOT_INSTALL_DIR=${installDir}, XDG_DATA_HOME=${dataHome})...\n`,
    });

    const installEnv: NodeJS.ProcessEnv = {
      ...process.env,
      BLOODSHOT_INSTALL_DIR: installDir,
      XDG_DATA_HOME: dataHome,
      HOME: homeDir,
      TMPDIR: tmpDir,
    };

    const instRes = await runCommandStreaming({
      cmd: 'sh',
      args: [installerPath],
      displayCommand: `BLOODSHOT_INSTALL_DIR="${installDir}" XDG_DATA_HOME="${dataHome}" HOME="${homeDir}" sh install.sh`,
      cwd: tmpDir,
      env: installEnv,
      timeoutMs: instStepTimeout,
      timeoutMessage: instUsesTotalCap
        ? `\n[timeout] ${makeTotalTimeoutMsg()}\n`
        : undefined,
      abortSignal,
      onLog: (stream, text) => emit({ type: 'step_log', step: 'install', stream, text }),
    });

    const bloodshotBin = path.join(installDir, 'bloodshot');
    const installDuration = dlRes.durationMs + instRes.durationMs;

    if (
      instRes.exitCode !== 0 ||
      instRes.timedOut ||
      instRes.aborted ||
      !fs.existsSync(bloodshotBin)
    ) {
      const combined = `${instRes.stderr}\n${instRes.stdout}\n${instRes.spawnError ?? ''}`.trim();
      const missing = detectFailureMissing(combined);
      if (!fs.existsSync(bloodshotBin) && instRes.exitCode === 0) {
        missing.push(`Expected binary at ${bloodshotBin}`);
      }
      // Combine with env missing notes if relevant (e.g. root / missing tools)
      for (const item of envMissing) {
        if (
          /root|curl|jq|tar|openssl|glibc|avx2|bmi2|x86_64/i.test(item) &&
          !missing.includes(item)
        ) {
          missing.push(item);
        }
      }
      const errMsg = instRes.timedOut
        ? instUsesTotalCap || getRemainingMs() === 0
          ? makeTotalTimeoutMsg()
          : `Bloodshot installation timed out after ${Math.round(instStepTimeout / 1000)}s.`
        : combined || `Installer exited with code ${instRes.exitCode}.`;
      emit({
        type: 'step_end',
        step: 'install',
        status: 'fail',
        durationMs: installDuration,
        command: instRes.command,
        exitCode: instRes.exitCode,
        timedOut: instRes.timedOut,
        error: errMsg,
        missing,
      });
      failRun(errMsg, instRes.command, instRes.exitCode, missing);
      return;
    }

    emit({
      type: 'step_end',
      step: 'install',
      status: 'pass',
      durationMs: installDuration,
      command: instRes.command,
      exitCode: instRes.exitCode,
    });

    // STEP 3: Run bloodshot version, then BLOODSHOT_TRACE=cpu bloodshot demo copper_relay -o out.mp4
    const runDisplayCmd = `bloodshot version && BLOODSHOT_TRACE=cpu bloodshot demo copper_relay -o out.mp4`;
    const verRemaining = getRemainingMs();
    emit({
      type: 'step_start',
      step: 'run',
      label: 'Run Bloodshot',
      command: runDisplayCmd,
      timeoutMs: Math.min(TIMEOUTS.version + TIMEOUTS.demo, verRemaining),
    });

    if (verRemaining <= 0) {
      const errMsg = makeTotalTimeoutMsg();
      emit({
        type: 'step_end',
        step: 'run',
        status: 'fail',
        durationMs: 0,
        command: runDisplayCmd,
        exitCode: null,
        timedOut: true,
        error: errMsg,
      });
      failRun(errMsg, runDisplayCmd, null);
      return;
    }

    const runEnv: NodeJS.ProcessEnv = {
      ...installEnv,
      PATH: `${installDir}:${process.env.PATH ?? '/usr/bin:/bin'}`,
      BLOODSHOT_TRACE: 'cpu',
      BLOODSHOT_GPU_INFO: '1',
      BLOOD_CACHE_DIR: path.join(tmpDir, 'blood-cache'),
    };

    try {
      fs.mkdirSync(path.join(tmpDir, 'blood-cache'), { mode: 0o700 });
    } catch {
      // ignore
    }

    emit({
      type: 'step_log',
      step: 'run',
      stream: 'info',
      text: `$ ${bloodshotBin} version\n`,
    });

    const verStepTimeout = Math.min(TIMEOUTS.version, verRemaining);
    const verUsesTotalCap = verRemaining <= TIMEOUTS.version;

    const verRes = await runCommandStreaming({
      cmd: bloodshotBin,
      args: ['version'],
      displayCommand: `${bloodshotBin} version`,
      cwd: workDir,
      env: runEnv,
      timeoutMs: verStepTimeout,
      timeoutMessage: verUsesTotalCap
        ? `\n[timeout] ${makeTotalTimeoutMsg()}\n`
        : undefined,
      abortSignal,
      onLog: (stream, text) => emit({ type: 'step_log', step: 'run', stream, text }),
    });

    if (verRes.exitCode !== 0 || verRes.timedOut || verRes.aborted) {
      const combined = `${verRes.stderr}\n${verRes.stdout}\n${verRes.spawnError ?? ''}`.trim();
      const missing = detectFailureMissing(combined);
      const errMsg = verRes.timedOut
        ? verUsesTotalCap || getRemainingMs() === 0
          ? makeTotalTimeoutMsg()
          : `bloodshot version timed out after ${Math.round(verStepTimeout / 1000)}s.`
        : combined || `bloodshot version exited with code ${verRes.exitCode}.`;
      emit({
        type: 'step_end',
        step: 'run',
        status: 'fail',
        durationMs: verRes.durationMs,
        command: verRes.command,
        exitCode: verRes.exitCode,
        timedOut: verRes.timedOut,
        error: errMsg,
        missing,
      });
      failRun(errMsg, verRes.command, verRes.exitCode, missing);
      return;
    }

    const demoRemaining = getRemainingMs();
    if (demoRemaining <= 0) {
      const errMsg = makeTotalTimeoutMsg();
      emit({
        type: 'step_end',
        step: 'run',
        status: 'fail',
        durationMs: verRes.durationMs,
        command: `BLOODSHOT_TRACE=cpu ${bloodshotBin} demo copper_relay -o out.mp4`,
        exitCode: null,
        timedOut: true,
        error: errMsg,
      });
      failRun(errMsg, `BLOODSHOT_TRACE=cpu ${bloodshotBin} demo copper_relay -o out.mp4`, null);
      return;
    }

    const demoStepTimeout = Math.min(TIMEOUTS.demo, demoRemaining);
    const demoUsesTotalCap = demoRemaining <= TIMEOUTS.demo;

    emit({
      type: 'step_log',
      step: 'run',
      stream: 'info',
      text: `\n$ BLOODSHOT_TRACE=cpu ${bloodshotBin} demo copper_relay -o ${outputMp4}\n`,
    });

    const demoStart = Date.now();
    const demoRes = await runCommandStreaming({
      cmd: bloodshotBin,
      args: ['demo', 'copper_relay', '-o', outputMp4],
      displayCommand: `BLOODSHOT_TRACE=cpu ${bloodshotBin} demo copper_relay -o out.mp4`,
      cwd: workDir,
      env: runEnv,
      timeoutMs: demoStepTimeout,
      timeoutMessage: demoUsesTotalCap
        ? `\n[timeout] ${makeTotalTimeoutMsg()}\n`
        : undefined,
      abortSignal,
      onLog: (stream, text) => emit({ type: 'step_log', step: 'run', stream, text }),
    });
    const renderMs = Date.now() - demoStart;

    if (demoRes.exitCode !== 0 || demoRes.timedOut || demoRes.aborted) {
      const combined = `${demoRes.stderr}\n${demoRes.stdout}\n${demoRes.spawnError ?? ''}`.trim();
      const missing = detectFailureMissing(combined);
      for (const item of envMissing) {
        if (/vulkan|ffmpeg|avx2|bmi2|glibc/i.test(item) && !missing.includes(item)) {
          missing.push(item);
        }
      }
      const errMsg = demoRes.timedOut
        ? demoUsesTotalCap || getRemainingMs() === 0
          ? makeTotalTimeoutMsg()
          : `bloodshot demo copper_relay timed out after ${Math.round(demoStepTimeout / 1000)}s.`
        : combined || `bloodshot demo copper_relay exited with code ${demoRes.exitCode}.`;
      emit({
        type: 'step_end',
        step: 'run',
        status: 'fail',
        durationMs: verRes.durationMs + demoRes.durationMs,
        command: demoRes.command,
        exitCode: demoRes.exitCode,
        timedOut: demoRes.timedOut,
        error: errMsg,
        missing,
      });
      failRun(errMsg, demoRes.command, demoRes.exitCode, missing);
      return;
    }

    emit({
      type: 'step_end',
      step: 'run',
      status: 'pass',
      durationMs: verRes.durationMs + demoRes.durationMs,
      command: demoRes.command,
      exitCode: demoRes.exitCode,
    });

    // STEP 4: Verify MP4 output genuinely exists and has MP4 ftyp header
    const verifyStart = Date.now();
    const verifyRemaining = getRemainingMs();
    emit({
      type: 'step_start',
      step: 'verify',
      label: 'Verify MP4 output',
      command: `stat & verify MP4 header: ${outputMp4}`,
      timeoutMs: Math.min(TIMEOUTS.verify, verifyRemaining),
    });

    if (verifyRemaining <= 0) {
      const errMsg = makeTotalTimeoutMsg();
      emit({
        type: 'step_end',
        step: 'verify',
        status: 'fail',
        durationMs: Date.now() - verifyStart,
        command: 'check out.mp4',
        exitCode: null,
        timedOut: true,
        error: errMsg,
      });
      failRun(errMsg, 'check out.mp4', null);
      return;
    }

    if (!fs.existsSync(outputMp4)) {
      const errMsg = `Bloodshot exited 0, but no output file was created at ${outputMp4}.`;
      emit({
        type: 'step_end',
        step: 'verify',
        status: 'fail',
        durationMs: Date.now() - verifyStart,
        command: 'check out.mp4',
        exitCode: 1,
        error: errMsg,
        missing: ['Expected output MP4 file (out.mp4) was not created.'],
      });
      failRun(errMsg, 'check out.mp4', 1, ['out.mp4']);
      return;
    }

    const stat = fs.statSync(outputMp4);
    if (stat.size <= 0) {
      const errMsg = `Bloodshot produced an empty file (0 bytes) at ${outputMp4}.`;
      emit({
        type: 'step_end',
        step: 'verify',
        status: 'fail',
        durationMs: Date.now() - verifyStart,
        command: 'check out.mp4',
        exitCode: 1,
        error: errMsg,
        missing: ['Non-empty MP4 output file.'],
      });
      failRun(errMsg, 'check out.mp4', 1, ['Non-empty MP4 file']);
      return;
    }

    const mp4Valid = isValidMp4File(outputMp4);
    if (!mp4Valid) {
      const errMsg = `Output file (${stat.size} bytes) does not contain a valid MP4 ftyp header.`;
      emit({
        type: 'step_end',
        step: 'verify',
        status: 'fail',
        durationMs: Date.now() - verifyStart,
        command: 'check out.mp4 ftyp header',
        exitCode: 1,
        error: errMsg,
        missing: ['Valid MP4 container header (ftyp).'],
      });
      failRun(errMsg, 'check out.mp4 ftyp header', 1, ['Valid MP4 container header']);
      return;
    }

    keepTempDir = true;
    videosMap.set(runId, {
      runId,
      tmpDir,
      videoPath: outputMp4,
      sizeBytes: stat.size,
      renderMs,
      createdAt: Date.now(),
    });
    pruneOldVideos();

    const videoMeta: BloodshotVideoMeta = {
      runId,
      videoUrl: `/api/bloodshot-test/video/${encodeURIComponent(runId)}`,
      fileName: 'out.mp4',
      sizeBytes: stat.size,
      renderMs,
      mp4Valid: true,
    };

    emit({
      type: 'step_log',
      step: 'verify',
      stream: 'info',
      text: `Verified MP4: ${stat.size} bytes (ftyp header OK)\nRender time: ${(renderMs / 1000).toFixed(2)}s\n`,
    });

    emit({
      type: 'step_end',
      step: 'verify',
      status: 'pass',
      durationMs: Date.now() - verifyStart,
      command: 'check out.mp4',
      exitCode: 0,
    });

    emit({ type: 'video_ready', video: videoMeta });
    emit({
      type: 'run_end',
      runId,
      ok: true,
      totalMs: Date.now() - totalStart,
      video: videoMeta,
    });
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    failRun(errMsg, undefined, null, detectFailureMissing(errMsg));
  } finally {
    globalState.__bloodshotRunning = false;
    if (!keepTempDir) {
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch {
        // ignore cleanup error
      }
    }
  }
}
