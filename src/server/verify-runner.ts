import { spawn } from "node:child_process";
import { stat } from "node:fs/promises";
import { performance } from "node:perf_hooks";

const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;
const DEFAULT_MAX_TAIL_BYTES = 8192;
const KILL_GRACE_MS = 2000;
const FORCE_CLOSE_MS = 250;

export interface VerifyOptions {
  cwd: string;
  command: string;
  timeoutMs?: number;
  maxTailBytes?: number;
  signal?: AbortSignal;
  env?: Record<string, string>;
}

export interface VerifyResult {
  ok: boolean;
  exitCode: number | null;
  timedOut: boolean;
  aborted: boolean;
  durationMs: number;
  outputTail: string;
}

class TailBuffer {
  private buf: Buffer | null = null;
  private writePos = 0;
  private filled = false;
  private truncated = false;

  constructor(private readonly maxBytes: number) {}

  append(chunk: Buffer) {
    if (this.maxBytes === 0 || chunk.length === 0) return;
    if (this.filled || this.writePos + chunk.length > this.maxBytes) {
      this.truncated = true;
    }
    if (!this.buf) this.buf = Buffer.allocUnsafe(this.maxBytes);
    if (chunk.length >= this.maxBytes) {
      chunk.copy(this.buf, 0, chunk.length - this.maxBytes, chunk.length);
      this.writePos = 0;
      this.filled = true;
      return;
    }
    const firstPart = Math.min(chunk.length, this.maxBytes - this.writePos);
    chunk.copy(this.buf, this.writePos, 0, firstPart);
    const remainder = chunk.length - firstPart;
    if (remainder > 0) {
      chunk.copy(this.buf, 0, firstPart, chunk.length);
      this.writePos = remainder;
      this.filled = true;
    } else {
      this.writePos += firstPart;
      if (this.writePos === this.maxBytes) {
        this.writePos = 0;
        this.filled = true;
      }
    }
  }

  toOutputString(): string {
    if (!this.buf) return "";
    const raw = !this.filled
      ? this.buf.subarray(0, this.writePos)
      : this.writePos === 0
        ? this.buf
        : Buffer.concat(
            [this.buf.subarray(this.writePos), this.buf.subarray(0, this.writePos)],
            this.maxBytes,
          );
    let start = 0;
    if (this.truncated) {
      while (start < raw.length && start < 3 && (raw[start] & 0xc0) === 0x80) {
        start++;
      }
    }
    return raw.subarray(start).toString("utf8").replaceAll("\0", "").trimEnd();
  }
}

function signalProcessGroup(pid: number, signal: NodeJS.Signals) {
  if (process.platform === "win32") {
    try {
      process.kill(pid, signal);
    } catch {}
    return;
  }
  try {
    process.kill(-pid, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return;
    try {
      process.kill(pid, signal);
    } catch {}
  }
}

async function validateOptions(options: VerifyOptions) {
  const { cwd, command } = options;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxTailBytes = options.maxTailBytes ?? DEFAULT_MAX_TAIL_BYTES;

  if (!command?.trim()) {
    throw new Error("Verification command must be non-empty.");
  }
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error("Verification timeoutMs must be a positive finite number.");
  }
  if (!Number.isInteger(maxTailBytes) || maxTailBytes < 0) {
    throw new Error("Verification maxTailBytes must be a non-negative integer.");
  }
  if (!cwd?.trim()) {
    throw new Error("Verification cwd must be an existing directory.");
  }
  let info: Awaited<ReturnType<typeof stat>>;
  try {
    info = await stat(cwd);
  } catch (error) {
    throw new Error(`Verification cwd does not exist or is not accessible: ${cwd}`, { cause: error });
  }
  if (!info.isDirectory()) {
    throw new Error(`Verification cwd is not a directory: ${cwd}`);
  }
  return { cwd, command, timeoutMs, maxTailBytes };
}

export async function runVerifyCommand(options: VerifyOptions): Promise<VerifyResult> {
  const { cwd, command, timeoutMs, maxTailBytes } = await validateOptions(options);
  const signal = options.signal;

  if (signal?.aborted) {
    return {
      ok: false,
      exitCode: null,
      timedOut: false,
      aborted: true,
      durationMs: 0,
      outputTail: "",
    };
  }

  const startedAt = performance.now();
  const tail = new TailBuffer(maxTailBytes);

  return new Promise<VerifyResult>((resolve, reject) => {
    const child = spawn("/bin/sh", ["-c", command], {
      cwd,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        CI: "1",
        GIT_TERMINAL_PROMPT: "0",
        GH_PROMPT_DISABLED: "1",
        ...options.env,
      },
    });

    let settled = false;
    let stopReason: "timeout" | "abort" | null = null;
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    let forceCloseTimer: ReturnType<typeof setTimeout> | undefined;

    const cleanup = () => {
      clearTimeout(timeoutTimer);
      clearTimeout(killTimer);
      clearTimeout(forceCloseTimer);
      signal?.removeEventListener("abort", onAbort);
    };

    const finish = (exitCode: number | null) => {
      if (settled) return;
      settled = true;
      cleanup();
      const timedOut = stopReason === "timeout";
      const aborted = stopReason === "abort";
      resolve({
        ok: exitCode === 0 && !timedOut && !aborted,
        exitCode,
        timedOut,
        aborted,
        durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
        outputTail: tail.toOutputString(),
      });
    };

    const terminate = (reason: "timeout" | "abort") => {
      if (settled || stopReason !== null) return;
      stopReason = reason;
      clearTimeout(timeoutTimer);
      const pid = child.pid;
      if (pid === undefined) return;
      signalProcessGroup(pid, "SIGTERM");
      killTimer = setTimeout(() => {
        killTimer = undefined;
        if (settled) return;
        signalProcessGroup(pid, "SIGKILL");
        forceCloseTimer = setTimeout(() => {
          forceCloseTimer = undefined;
          if (settled) return;
          child.stdout?.destroy();
          child.stderr?.destroy();
          finish(child.exitCode);
        }, FORCE_CLOSE_MS);
      }, KILL_GRACE_MS);
    };

    const onAbort = () => terminate("abort");
    const onChunk = (chunk: Buffer | string) => {
      tail.append(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    };

    child.stdout?.on("data", onChunk);
    child.stderr?.on("data", onChunk);

    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    });

    child.on("close", (code) => {
      finish(code);
    });

    timeoutTimer = setTimeout(() => terminate("timeout"), Math.min(timeoutMs, 2_147_483_647));
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
