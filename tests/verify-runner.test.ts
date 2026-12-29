import assert from "node:assert/strict";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { runVerifyCommand } from "../src/server/verify-runner";

async function withTempDir(run: (dir: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "kestrel-verify-"));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function waitForFile(path: string, timeoutMs = 3000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const content = (await readFile(path, "utf8")).trim();
      if (content) return content;
    } catch {}
    await delay(20);
  }
  throw new Error(`Timed out waiting for file: ${path}`);
}

async function waitForProcessExit(pid: number, timeoutMs = 2000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isProcessAlive(pid)) return true;
    await delay(20);
  }
  return !isProcessAlive(pid);
}

test("passing command returns ok, exitCode 0, captured output, env, and duration", async () => {
  await withTempDir(async (dir) => {
    const result = await runVerifyCommand({
      cwd: dir,
      command:
        'printf "hello\\0world\\nCI=%s GIT=%s GH=%s CUSTOM=%s   \\n" "$CI" "$GIT_TERMINAL_PROMPT" "$GH_PROMPT_DISABLED" "$CUSTOM_FLAG"',
      env: { CUSTOM_FLAG: "yes" },
    });

    assert.equal(result.ok, true);
    assert.equal(result.exitCode, 0);
    assert.equal(result.timedOut, false);
    assert.equal(result.aborted, false);
    assert.ok(result.durationMs >= 0);
    assert.equal(result.outputTail, "helloworld\nCI=1 GIT=0 GH=1 CUSTOM=yes");
  });
});

test("failing command returns ok false, non-zero exitCode, and combined stdout/stderr tail", async () => {
  await withTempDir(async (dir) => {
    const result = await runVerifyCommand({
      cwd: dir,
      command: 'echo "out line"; echo "err line" >&2; exit 42',
    });

    assert.equal(result.ok, false);
    assert.equal(result.exitCode, 42);
    assert.equal(result.timedOut, false);
    assert.equal(result.aborted, false);
    assert.ok(result.durationMs >= 0);
    assert.match(result.outputTail, /out line/);
    assert.match(result.outputTail, /err line/);
  });
});

test("large output over 64 KB is bounded to maxTailBytes while keeping final bytes", async () => {
  await withTempDir(async (dir) => {
    const maxTailBytes = 4096;
    const result = await runVerifyCommand({
      cwd: dir,
      maxTailBytes,
      command: `"${process.execPath}" -e 'process.stdout.write("START_MARKER\\n"); for (let i = 0; i < 256; i++) process.stdout.write("x".repeat(512) + "\\n"); process.stderr.write("FINAL_ERROR_MARKER_42\\n"); process.exit(1);'`,
    });

    assert.equal(result.ok, false);
    assert.equal(result.exitCode, 1);
    assert.equal(result.timedOut, false);
    assert.equal(result.aborted, false);
    assert.ok(Buffer.byteLength(result.outputTail, "utf8") <= maxTailBytes);
    assert.ok(!result.outputTail.includes("START_MARKER"));
    assert.ok(result.outputTail.endsWith("FINAL_ERROR_MARKER_42"));
  });
});

test("maxTailBytes of 0 discards output without error", async () => {
  await withTempDir(async (dir) => {
    const result = await runVerifyCommand({
      cwd: dir,
      maxTailBytes: 0,
      command: 'echo "discarded"',
    });

    assert.equal(result.ok, true);
    assert.equal(result.exitCode, 0);
    assert.equal(result.outputTail, "");
  });
});

test("truncating multi-byte UTF-8 output keeps valid text within maxTailBytes", async () => {
  await withTempDir(async (dir) => {
    const maxTailBytes = 64;
    const result = await runVerifyCommand({
      cwd: dir,
      maxTailBytes,
      command: `"${process.execPath}" -e 'process.stdout.write("😀".repeat(40) + "TAIL_OK");'`,
    });

    assert.equal(result.ok, true);
    assert.equal(result.exitCode, 0);
    assert.ok(Buffer.byteLength(result.outputTail, "utf8") <= maxTailBytes);
    assert.ok(!result.outputTail.startsWith("\uFFFD"));
    assert.ok(result.outputTail.endsWith("TAIL_OK"));
  });
});

test("timeout kills long-running command and child process", async () => {
  await withTempDir(async (dir) => {
    const pidFile = join(dir, "child.pid");
    const result = await runVerifyCommand({
      cwd: dir,
      timeoutMs: 400,
      command:
        'sleep 30 & pid=$!; printf "%s" "$pid" > child.pid.tmp && mv child.pid.tmp child.pid; echo "running"; wait',
    });

    assert.equal(result.ok, false);
    assert.equal(result.timedOut, true);
    assert.equal(result.aborted, false);
    assert.ok(result.durationMs < 5000);
    assert.equal(result.outputTail, "running");

    const childPid = Number(await waitForFile(pidFile, 500));
    assert.ok(Number.isInteger(childPid) && childPid > 0);
    assert.equal(await waitForProcessExit(childPid), true);
  });
});

test("timeout escalates to SIGKILL when process group ignores SIGTERM", async () => {
  await withTempDir(async (dir) => {
    const pidFile = join(dir, "stubborn.pid");
    const result = await runVerifyCommand({
      cwd: dir,
      timeoutMs: 200,
      command:
        'trap "" TERM; sleep 30 & pid=$!; printf "%s" "$pid" > stubborn.pid.tmp && mv stubborn.pid.tmp stubborn.pid; echo "stubborn"; wait',
    });

    assert.equal(result.ok, false);
    assert.equal(result.timedOut, true);
    assert.equal(result.aborted, false);
    assert.ok(result.durationMs >= 1800 && result.durationMs < 8000);
    assert.equal(result.outputTail, "stubborn");

    const childPid = Number(await waitForFile(pidFile, 500));
    assert.ok(Number.isInteger(childPid) && childPid > 0);
    assert.equal(await waitForProcessExit(childPid), true);
  });
});

test("AbortController terminates a running command and its child process cleanly", async () => {
  await withTempDir(async (dir) => {
    const pidFile = join(dir, "abort.pid");
    const controller = new AbortController();

    const pending = runVerifyCommand({
      cwd: dir,
      timeoutMs: 30_000,
      signal: controller.signal,
      command:
        'sleep 30 & pid=$!; printf "%s" "$pid" > abort.pid.tmp && mv abort.pid.tmp abort.pid; echo "started"; wait',
    });

    const childPid = Number(await waitForFile(pidFile));
    assert.ok(Number.isInteger(childPid) && childPid > 0);
    controller.abort();

    const result = await pending;
    assert.equal(result.ok, false);
    assert.equal(result.aborted, true);
    assert.equal(result.timedOut, false);
    assert.equal(result.exitCode, null);
    assert.ok(result.durationMs < 5000);
    assert.equal(await waitForProcessExit(childPid), true);
  });
});

test("already-aborted signal returns immediately without spawning", async () => {
  await withTempDir(async (dir) => {
    const marker = join(dir, "spawned.txt");
    const controller = new AbortController();
    controller.abort();

    const result = await runVerifyCommand({
      cwd: dir,
      signal: controller.signal,
      command: 'echo "ran" > spawned.txt',
    });

    assert.equal(result.ok, false);
    assert.equal(result.aborted, true);
    assert.equal(result.timedOut, false);
    assert.equal(result.exitCode, null);
    assert.equal(result.durationMs, 0);
    assert.equal(result.outputTail, "");
    await assert.rejects(() => access(marker));
  });
});

test("invalid cwd or empty command throws a clear error", async () => {
  await withTempDir(async (dir) => {
    const filePath = join(dir, "not-a-dir.txt");
    await writeFile(filePath, "hello", "utf8");

    await assert.rejects(
      () => runVerifyCommand({ cwd: join(dir, "missing"), command: "echo hi" }),
      /cwd/i,
    );
    await assert.rejects(() => runVerifyCommand({ cwd: filePath, command: "echo hi" }), /directory/i);
    await assert.rejects(() => runVerifyCommand({ cwd: dir, command: "   \n\t " }), /command/i);
    await assert.rejects(
      () => runVerifyCommand({ cwd: dir, command: "echo hi", timeoutMs: 0 }),
      /timeoutMs/i,
    );
    await assert.rejects(
      () => runVerifyCommand({ cwd: dir, command: "echo hi", maxTailBytes: -1 }),
      /maxTailBytes/i,
    );
  });
});
