import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import { Worker } from "node:worker_threads";
import { normalizeT3Status, readT3ThreadStates } from "../src/server/t3-state";

function makeTempDir(t: TestContext): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "kestrel-t3-state-")));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

test("readT3ThreadStates returns empty sqlite result immediately for empty input", async (t) => {
  const missingDir = join(makeTempDir(t), "does-not-exist");
  const result = await readT3ThreadStates([], missingDir);
  assert.equal(result.source, "sqlite");
  assert.equal(result.threads.size, 0);
});

test("reads 120 requested non-deleted threads in one call and excludes deleted and unrequested rows", async (t) => {
  const dir = makeTempDir(t);
  const db = new DatabaseSync(join(dir, "statev2.sqlite"));
  db.exec(`
    CREATE TABLE orchestration_v2_projection_threads (
      thread_id TEXT PRIMARY KEY,
      status TEXT,
      branch TEXT,
      pending_request_count INTEGER,
      updated_at TEXT,
      error TEXT,
      deleted_at TEXT
    );
  `);
  const insert = db.prepare(
    "INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, ?, ?)",
  );

  const requestedIds: string[] = [];
  const expectedStatuses = new Map<string, { status: string; pending: number; error: string | null }>();
  const fixtures: Array<{
    rawStatus: string;
    pending: number;
    error: string | null;
    expectedStatus: string;
    expectedError: string | null;
  }> = [
    { rawStatus: "running", pending: 0, error: null, expectedStatus: "running", expectedError: null },
    {
      rawStatus: "completed",
      pending: 0,
      error: null,
      expectedStatus: "completed",
      expectedError: null,
    },
    {
      rawStatus: "running",
      pending: 2,
      error: null,
      expectedStatus: "Waiting for input",
      expectedError: null,
    },
    {
      rawStatus: "interrupted",
      pending: 0,
      error: null,
      expectedStatus: "Stopped",
      expectedError: null,
    },
    {
      rawStatus: "failed",
      pending: 0,
      error: "HTTP 429 Too Many Requests",
      expectedStatus: "Rate limited",
      expectedError: "HTTP 429 Too Many Requests",
    },
    {
      rawStatus: "failed",
      pending: 0,
      error: "Out of credits for workspace",
      expectedStatus: "Out of credits",
      expectedError: "Out of credits for workspace",
    },
    {
      rawStatus: "failed",
      pending: 0,
      error: "Worker crashed",
      expectedStatus: "Failed",
      expectedError: "Worker crashed",
    },
  ];

  for (let i = 0; i < 120; i++) {
    const id = `thread-${String(i).padStart(3, "0")}`;
    const fixture = fixtures[i % fixtures.length];
    const updatedAt = `2026-12-29T10:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}.000Z`;
    insert.run(
      id,
      fixture.rawStatus,
      `kestrel/kes-${i}`,
      fixture.pending,
      updatedAt,
      fixture.error,
      null,
    );
    requestedIds.push(id);
    expectedStatuses.set(id, {
      status: fixture.expectedStatus,
      pending: fixture.pending,
      error: fixture.expectedError,
    });
  }

  for (let i = 0; i < 15; i++) {
    const deletedId = `deleted-${i}`;
    insert.run(
      deletedId,
      "running",
      `kestrel/deleted-${i}`,
      0,
      "2026-12-29T09:00:00.000Z",
      null,
      "2026-12-29T09:30:00.000Z",
    );
    requestedIds.push(deletedId);
  }

  for (let i = 0; i < 15; i++) {
    insert.run(
      `unrequested-${i}`,
      "completed",
      `kestrel/unrequested-${i}`,
      0,
      "2026-12-29T08:00:00.000Z",
      null,
      null,
    );
  }
  db.close();

  const withDuplicates = [...requestedIds, "thread-000", "thread-050", "thread-119"];
  const result = await readT3ThreadStates(withDuplicates, dir);

  assert.equal(result.source, "sqlite");
  assert.equal(result.threads.size, 120);

  for (let i = 0; i < 120; i++) {
    const id = `thread-${String(i).padStart(3, "0")}`;
    const snap = result.threads.get(id);
    const expected = expectedStatuses.get(id);
    assert.ok(snap, `missing snapshot for ${id}`);
    assert.ok(expected);
    assert.deepEqual(snap, {
      threadId: id,
      status: expected.status,
      branch: `kestrel/kes-${i}`,
      pendingRequestCount: expected.pending,
      updatedAt: `2026-12-29T10:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}.000Z`,
      error: expected.error,
    });
  }

  for (let i = 0; i < 15; i++) {
    assert.equal(result.threads.has(`deleted-${i}`), false);
    assert.equal(result.threads.has(`unrequested-${i}`), false);
    assert.equal(result.deletedThreadIds?.has(`deleted-${i}`), true);
    assert.equal(result.deletedThreadIds?.has(`unrequested-${i}`), false);
  }
  assert.equal(result.deletedThreadIds?.size, 15);
});

test("handles column-based without deleted_at and payload_json-based projection tables", async (t) => {
  const colDir = makeTempDir(t);
  const colDb = new DatabaseSync(join(colDir, "statev2.sqlite"));
  colDb.exec(`
    CREATE TABLE orchestration_v2_projection_threads (
      thread_id TEXT PRIMARY KEY,
      status TEXT,
      branch TEXT,
      pending_request_count INTEGER,
      updated_at TEXT,
      error TEXT
    );
  `);
  colDb
    .prepare("INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, ?)")
    .run("col-1", "waiting", "feat/col", 0, "2026-12-29T11:00:00.000Z", null);
  colDb
    .prepare("INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, ?)")
    .run("col-2", "rolled_back", "feat/col-2", 0, "2026-12-29T11:05:00.000Z", "manual stop");
  colDb.close();

  const colResult = await readT3ThreadStates(["col-1", "col-2"], colDir);
  assert.equal(colResult.source, "sqlite");
  assert.deepEqual(colResult.threads.get("col-1"), {
    threadId: "col-1",
    status: "Waiting for input",
    branch: "feat/col",
    pendingRequestCount: 0,
    updatedAt: "2026-12-29T11:00:00.000Z",
    error: null,
  });
  assert.deepEqual(colResult.threads.get("col-2"), {
    threadId: "col-2",
    status: "Stopped",
    branch: "feat/col-2",
    pendingRequestCount: 0,
    updatedAt: "2026-12-29T11:05:00.000Z",
    error: "manual stop",
  });

  const jsonDir = makeTempDir(t);
  const jsonDb = new DatabaseSync(join(jsonDir, "statev2.sqlite"));
  jsonDb.exec(`
    CREATE TABLE orchestration_v2_projection_threads (
      thread_id TEXT PRIMARY KEY,
      deleted_at TEXT,
      payload_json TEXT NOT NULL
    );
  `);
  const insertJson = jsonDb.prepare("INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?)");
  insertJson.run(
    "json-1",
    null,
    JSON.stringify({
      status: "running",
      branch: "feat/json-1",
      pendingRequestCount: 1,
      updatedAt: "2026-12-29T12:00:00.000Z",
    }),
  );
  insertJson.run(
    "json-2",
    null,
    JSON.stringify({
      status: "failed",
      branch: "feat/json-2",
      pendingRequestCount: 0,
      updatedAt: "2026-12-29T12:05:00.000Z",
      error: { message: "Rate limit exceeded" },
    }),
  );
  insertJson.run(
    "json-deleted",
    null,
    JSON.stringify({
      status: "running",
      deletedAt: "2026-12-29T12:10:00.000Z",
    }),
  );
  jsonDb.close();

  const jsonResult = await readT3ThreadStates(["json-1", "json-2", "json-deleted"], jsonDir);
  assert.equal(jsonResult.source, "sqlite");
  assert.equal(jsonResult.threads.size, 2);
  assert.deepEqual(jsonResult.threads.get("json-1"), {
    threadId: "json-1",
    status: "Waiting for input",
    branch: "feat/json-1",
    pendingRequestCount: 1,
    updatedAt: "2026-12-29T12:00:00.000Z",
    error: null,
  });
  assert.deepEqual(jsonResult.threads.get("json-2"), {
    threadId: "json-2",
    status: "Rate limited",
    branch: "feat/json-2",
    pendingRequestCount: 0,
    updatedAt: "2026-12-29T12:05:00.000Z",
    error: "Rate limit exceeded",
  });
});

test("reads multi-table T3 v2 schema with runs, provider threads, runtime requests, and run-scoped errors", async (t) => {
  const dir = makeTempDir(t);
  const db = new DatabaseSync(join(dir, "statev2.sqlite"));
  db.exec(`
    CREATE TABLE orchestration_v2_projection_threads (
      thread_id TEXT PRIMARY KEY,
      active_provider_thread_id TEXT,
      updated_at TEXT,
      deleted_at TEXT,
      payload_json TEXT NOT NULL
    );
    CREATE TABLE orchestration_v2_projection_provider_threads (
      provider_thread_id TEXT PRIMARY KEY,
      thread_id TEXT,
      status TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      payload_json TEXT NOT NULL
    );
    CREATE TABLE orchestration_v2_projection_runs (
      run_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      ordinal INTEGER NOT NULL,
      status TEXT NOT NULL,
      requested_at TEXT NOT NULL,
      completed_at TEXT,
      payload_json TEXT NOT NULL
    );
    CREATE TABLE orchestration_v2_projection_runtime_requests (
      runtime_request_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      status TEXT NOT NULL,
      resolved_at TEXT,
      payload_json TEXT NOT NULL
    );
    CREATE TABLE orchestration_v2_projection_turn_items (
      turn_item_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      run_id TEXT,
      ordinal INTEGER NOT NULL,
      type TEXT NOT NULL,
      payload_json TEXT NOT NULL
    );
  `);

  db.prepare("INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?)").run(
    "v2-recovered",
    "pt-1",
    "2026-12-29T13:00:00.000Z",
    null,
    JSON.stringify({ branch: "kestrel/v2-recovered" }),
  );
  db.prepare("INSERT INTO orchestration_v2_projection_provider_threads VALUES (?, ?, ?, ?, ?)").run(
    "pt-1",
    "v2-recovered",
    "idle",
    "2026-12-29T13:00:00.000Z",
    "{}",
  );
  db.prepare("INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, ?, ?, ?, ?, ?)").run(
    "run-old",
    "v2-recovered",
    1,
    "failed",
    "2026-12-29T12:00:00.000Z",
    "2026-12-29T12:05:00.000Z",
    "{}",
  );
  db.prepare("INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, ?, ?, ?, ?, ?)").run(
    "run-new",
    "v2-recovered",
    2,
    "completed",
    "2026-12-29T12:30:00.000Z",
    "2026-12-29T13:00:00.000Z",
    "{}",
  );
  db.prepare("INSERT INTO orchestration_v2_projection_turn_items VALUES (?, ?, ?, ?, ?, ?)").run(
    "err-old",
    "v2-recovered",
    "run-old",
    1,
    "error",
    JSON.stringify({ failure: { message: "Out of credits" } }),
  );

  db.prepare("INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?)").run(
    "v2-failed",
    "pt-2",
    "2026-12-29T13:10:00.000Z",
    null,
    JSON.stringify({ branch: "kestrel/v2-failed" }),
  );
  db.prepare("INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, ?, ?, ?, ?, ?)").run(
    "run-fail",
    "v2-failed",
    1,
    "failed",
    "2026-12-29T13:05:00.000Z",
    "2026-12-29T13:10:00.000Z",
    "{}",
  );
  db.prepare("INSERT INTO orchestration_v2_projection_turn_items VALUES (?, ?, ?, ?, ?, ?)").run(
    "err-fail",
    "v2-failed",
    "run-fail",
    2,
    "error",
    JSON.stringify({ failure: { message: "Usage limit reached" } }),
  );

  db.prepare("INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?)").run(
    "v2-waiting",
    "pt-3",
    "2026-12-29T13:20:00.000Z",
    null,
    JSON.stringify({ branch: "kestrel/v2-waiting" }),
  );
  db.prepare("INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, ?, ?, ?, ?, ?)").run(
    "run-wait",
    "v2-waiting",
    1,
    "running",
    "2026-12-29T13:15:00.000Z",
    null,
    "{}",
  );
  db.prepare("INSERT INTO orchestration_v2_projection_runtime_requests VALUES (?, ?, ?, ?, ?)").run(
    "req-open",
    "v2-waiting",
    "pending",
    null,
    "{}",
  );
  db.prepare("INSERT INTO orchestration_v2_projection_runtime_requests VALUES (?, ?, ?, ?, ?)").run(
    "req-done",
    "v2-waiting",
    "resolved",
    "2026-12-29T13:18:00.000Z",
    "{}",
  );

  db.prepare("INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?)").run(
    "v2-provider-only",
    "pt-4",
    "2026-12-29T13:30:00.000Z",
    null,
    "{}",
  );
  db.prepare("INSERT INTO orchestration_v2_projection_provider_threads VALUES (?, ?, ?, ?, ?)").run(
    "pt-4",
    "v2-provider-only",
    "cancelled",
    "2026-12-29T13:30:00.000Z",
    JSON.stringify({ branch: "kestrel/provider-only" }),
  );
  db.close();

  const result = await readT3ThreadStates(
    ["v2-recovered", "v2-failed", "v2-waiting", "v2-provider-only"],
    dir,
  );
  assert.equal(result.source, "sqlite");
  assert.deepEqual(result.threads.get("v2-recovered"), {
    threadId: "v2-recovered",
    status: "completed",
    branch: "kestrel/v2-recovered",
    pendingRequestCount: 0,
    updatedAt: "2026-12-29T13:00:00.000Z",
    error: null,
  });
  assert.deepEqual(result.threads.get("v2-failed"), {
    threadId: "v2-failed",
    status: "Out of credits",
    branch: "kestrel/v2-failed",
    pendingRequestCount: 0,
    updatedAt: "2026-12-29T13:10:00.000Z",
    error: "Usage limit reached",
  });
  assert.deepEqual(result.threads.get("v2-waiting"), {
    threadId: "v2-waiting",
    status: "Waiting for input",
    branch: "kestrel/v2-waiting",
    pendingRequestCount: 1,
    updatedAt: "2026-12-29T13:20:00.000Z",
    error: null,
  });
  assert.deepEqual(result.threads.get("v2-provider-only"), {
    threadId: "v2-provider-only",
    status: "Stopped",
    branch: "kestrel/provider-only",
    pendingRequestCount: 0,
    updatedAt: "2026-12-29T13:30:00.000Z",
    error: null,
  });
});

test("normalizeT3Status classifies every terminal, limit, waiting, stopped, and active state", () => {
  assert.deepEqual(normalizeT3Status("failed", 0, "Rate limit exceeded"), {
    status: "Rate limited",
    reason: "Rate limit exceeded",
  });
  assert.deepEqual(normalizeT3Status("failed", 0, "HTTP 429 Too Many Requests"), {
    status: "Rate limited",
    reason: "HTTP 429 Too Many Requests",
  });
  assert.deepEqual(normalizeT3Status("failed", 0, "insufficient_quota"), {
    status: "Out of credits",
    reason: "insufficient_quota",
  });
  for (const activeOrCompleted of ["running", "starting", "queued", "preparing", "completed"]) {
    assert.deepEqual(normalizeT3Status(activeOrCompleted, 0, "Rate limit exceeded"), {
      status: activeOrCompleted,
      reason: null,
    });
    assert.deepEqual(normalizeT3Status(activeOrCompleted, 0, "You ran out of credits"), {
      status: activeOrCompleted,
      reason: null,
    });
    assert.deepEqual(normalizeT3Status(activeOrCompleted, 0, "Unexpected provider crash"), {
      status: activeOrCompleted,
      reason: null,
    });
  }
  assert.deepEqual(normalizeT3Status("waiting", 0, null), {
    status: "Waiting for input",
    reason: null,
  });
  assert.deepEqual(normalizeT3Status("running", 3, null), {
    status: "Waiting for input",
    reason: null,
  });
  for (const raw of ["interrupted", "cancelled", "canceled", "rolled_back"]) {
    assert.deepEqual(normalizeT3Status(raw, 0, null), {
      status: "Stopped",
      reason: null,
    });
  }
  assert.deepEqual(normalizeT3Status("failed", 0, null), {
    status: "Failed",
    reason: null,
  });
  const longError = "e".repeat(400);
  assert.deepEqual(normalizeT3Status("failed", 0, longError), {
    status: "Failed",
    reason: "e".repeat(350),
  });
  assert.deepEqual(normalizeT3Status("idle", 0, "Unexpected provider crash"), {
    status: "Failed",
    reason: "Unexpected provider crash",
  });
  assert.deepEqual(normalizeT3Status("running", 0, null), {
    status: "running",
    reason: null,
  });
  assert.deepEqual(normalizeT3Status("completed", 0, null), {
    status: "completed",
    reason: null,
  });
});

test("returns missing when statev2.sqlite does not exist and unavailable on corrupt or invalid DBs", async (t) => {
  const missingDir = makeTempDir(t);
  const missing = await readT3ThreadStates(["t1"], missingDir);
  assert.equal(missing.source, "missing");
  assert.equal(missing.threads.size, 0);

  const corruptDir = makeTempDir(t);
  writeFileSync(join(corruptDir, "statev2.sqlite"), "definitely not a sqlite database");
  const corrupt = await readT3ThreadStates(["t1"], corruptDir);
  assert.equal(corrupt.source, "unavailable");
  assert.equal(corrupt.threads.size, 0);

  const emptyDbDir = makeTempDir(t);
  const emptyDb = new DatabaseSync(join(emptyDbDir, "statev2.sqlite"));
  emptyDb.close();
  const noTable = await readT3ThreadStates(["t1"], emptyDbDir);
  assert.equal(noTable.source, "unavailable");
  assert.equal(noTable.threads.size, 0);
});

test("tolerates malformed payload_json rows without aborting polling for healthy threads", async (t) => {
  const dir = makeTempDir(t);
  const db = new DatabaseSync(join(dir, "statev2.sqlite"));
  db.exec(`
    CREATE TABLE orchestration_v2_projection_threads (
      thread_id TEXT PRIMARY KEY,
      status TEXT,
      branch TEXT,
      last_error TEXT,
      deleted_at TEXT,
      payload_json TEXT
    );
  `);
  const insert = db.prepare("INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, ?)");
  insert.run("corrupt-1", null, null, null, null, "{broken json");
  insert.run(
    "healthy-1",
    "running",
    "kestrel/kes-1",
    "stale error from retry",
    null,
    JSON.stringify({ pendingRequestCount: 0 }),
  );
  insert.run("completed-stale", "completed", "kestrel/kes-2", "Rate limit exceeded", null, "{}");
  insert.run("deleted-corrupt", "running", null, null, "2026-12-29T10:00:00.000Z", "{also broken");
  db.close();

  const result = await readT3ThreadStates(
    ["corrupt-1", "healthy-1", "completed-stale", "deleted-corrupt", "missing-id"],
    dir,
  );
  assert.equal(result.source, "sqlite");
  assert.equal(result.threads.size, 3);
  assert.equal(result.threads.get("corrupt-1")?.status, "unknown");
  assert.deepEqual(result.threads.get("healthy-1"), {
    threadId: "healthy-1",
    status: "running",
    branch: "kestrel/kes-1",
    pendingRequestCount: 0,
    updatedAt: null,
    error: null,
  });
  assert.deepEqual(result.threads.get("completed-stale"), {
    threadId: "completed-stale",
    status: "completed",
    branch: "kestrel/kes-2",
    pendingRequestCount: 0,
    updatedAt: null,
    error: null,
  });
  assert.equal(result.threads.has("deleted-corrupt"), false);
  assert.deepEqual([...(result.deletedThreadIds ?? [])], ["deleted-corrupt"]);

  // Polling only deleted threads still reports them in deletedThreadIds while keeping threads empty.
  const onlyDeleted = await readT3ThreadStates(["deleted-corrupt"], dir);
  assert.equal(onlyDeleted.source, "sqlite");
  assert.equal(onlyDeleted.threads.size, 0);
  assert.deepEqual([...(onlyDeleted.deletedThreadIds ?? [])], ["deleted-corrupt"]);
});

test("waits through a transient concurrent SQLite write lock via busy_timeout", async (t) => {
  const dir = makeTempDir(t);
  const dbPath = join(dir, "statev2.sqlite");
  const db = new DatabaseSync(dbPath);
  db.exec("CREATE TABLE orchestration_v2_projection_threads(thread_id TEXT PRIMARY KEY, status TEXT)");
  db.prepare("INSERT INTO orchestration_v2_projection_threads VALUES (?, ?)").run("busy-1", "running");
  db.close();

  const worker = new Worker(
    `
      const { parentPort, workerData } = require("node:worker_threads");
      const { DatabaseSync } = require("node:sqlite");
      const db = new DatabaseSync(workerData.dbPath);
      db.exec("BEGIN EXCLUSIVE");
      db.prepare("UPDATE orchestration_v2_projection_threads SET status='completed' WHERE thread_id='busy-1'").run();
      parentPort.postMessage("locked");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150);
      db.exec("COMMIT");
      db.close();
      parentPort.postMessage("done");
    `,
    { eval: true, workerData: { dbPath } },
  );
  t.after(() => worker.terminate());

  await new Promise<void>((resolve, reject) => {
    worker.once("message", (msg) => {
      if (msg === "locked") resolve();
    });
    worker.once("error", reject);
  });

  const result = await readT3ThreadStates(["busy-1"], dir);
  assert.equal(result.source, "sqlite");
  assert.equal(result.threads.get("busy-1")?.status, "completed");
});

test("defaults t3UserdataDir to T3CODE_HOME/userdata", async (t) => {
  const root = makeTempDir(t);
  const userdata = join(root, "userdata");
  mkdirSync(userdata, { recursive: true });
  const db = new DatabaseSync(join(userdata, "statev2.sqlite"));
  db.exec("CREATE TABLE orchestration_v2_projection_threads(thread_id TEXT PRIMARY KEY, status TEXT)");
  db.prepare("INSERT INTO orchestration_v2_projection_threads VALUES (?, ?)").run("env-1", "completed");
  db.close();

  const previous = process.env.T3CODE_HOME;
  process.env.T3CODE_HOME = root;
  t.after(() => {
    if (previous === undefined) delete process.env.T3CODE_HOME;
    else process.env.T3CODE_HOME = previous;
  });

  const result = await readT3ThreadStates(["env-1"]);
  assert.equal(result.source, "sqlite");
  assert.equal(result.threads.get("env-1")?.status, "completed");
});
