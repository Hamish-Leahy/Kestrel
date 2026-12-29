import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { FactoryEngine, type FactoryEngineDeps } from "../src/server/factory";
import { openDatabase } from "../src/server/storage";
import type { BulkThreadPollResult, BulkThreadSnapshot } from "../src/server/t3-state";
import { Problem, Tracker } from "../src/server/tracker";
import type { VerifyResult } from "../src/server/verify-runner";
import {
  createIssue,
  type FactoryRun,
  type Priority,
  type StopTarget,
  type Workspace,
} from "../src/shared/model";
import type { UsageLimit } from "../src/shared/usage";
import { addTeam } from "./team";

function setupDb(t: TestContext, onDisk = false) {
  let dir: string | null = null;
  const dbPath = onDisk
    ? (() => {
        dir = mkdtempSync(join(tmpdir(), "kestrel-factory-"));
        return join(dir, "kestrel.sqlite");
      })()
    : ":memory:";
  const db = openDatabase(dbPath);
  addTeam(db);
  t.after(() => {
    db.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });
  const tracker = new Tracker(db, "team");
  tracker.clearExamples();
  const personal = new Tracker(db, "personal");
  personal.clearExamples();
  const create = (
    title: string,
    extra: Partial<{
      project: string;
      priority: Priority;
      due: string | null;
      status: "Backlog" | "Todo" | "In progress" | "In review" | "Done" | "Canceled";
      blockedBy: string | null;
      assignee: "Me" | "AI" | "Unassigned";
    }> = {},
  ) => tracker.create(createIssue.parse({ title, project: "KES", ...extra }));
  return { db, tracker, personal, create };
}

function activeRunStats(db: ReturnType<typeof openDatabase>, workspace: Workspace) {
  const rows = db
    .prepare(
      `SELECT r.id,r.issueKey,r.stage,r.status,i.project
       FROM factory_runs r JOIN issues i ON i.key=r.issueKey JOIN projects p ON p.key=i.project
       WHERE p.workspace=? AND p.archived=0 AND r.status IN ('leased','running')`,
    )
    .all(workspace) as Array<{
    id: number;
    issueKey: string;
    stage: string;
    status: string;
    project: string;
  }>;
  const byProject = new Map<string, number>();
  const byIssue = new Map<string, number>();
  for (const row of rows) {
    byProject.set(row.project, (byProject.get(row.project) ?? 0) + 1);
    byIssue.set(row.issueKey, (byIssue.get(row.issueKey) ?? 0) + 1);
  }
  const duplicateIssues = [...byIssue.entries()].filter(([, count]) => count > 1);
  return { total: rows.length, byProject, duplicateIssues };
}

function okVerify(outputTail = "ok"): VerifyResult {
  return {
    ok: true,
    exitCode: 0,
    timedOut: false,
    aborted: false,
    durationMs: 12,
    outputTail,
  };
}

function failVerify(outputTail: string, exitCode = 1): VerifyResult {
  return {
    ok: false,
    exitCode,
    timedOut: false,
    aborted: false,
    durationMs: 18,
    outputTail,
  };
}

test("bounded concurrency drains 50 issues in priority order without exceeding cap or duplicating launches", async (t) => {
  const { db, tracker, create } = setupDb(t, true);
  tracker.saveFactory({
    project: null,
    mode: "running",
    autonomy: "auto_merge",
    maxConcurrency: 4,
    providerPool: ["codex/gpt-6.3-astra"],
    verifyCommand: "npm test",
    maxAttempts: 3,
  });

  const priorityCycle: Priority[] = ["None", "Low", "Medium", "High", "Urgent"];
  const createdKeys: string[] = [];
  for (let i = 0; i < 50; i++) {
    const priority = priorityCycle[i % priorityCycle.length];
    const due = i % 3 === 0 ? `2027-01-${String((i % 28) + 1).padStart(2, "0")}` : null;
    const issue = create(`Task ${i + 1}`, { project: "KES", priority, due });
    createdKeys.push(issue.key);
  }
  tracker.enqueueFactoryRuns({ keys: createdKeys });

  let clock = Date.now();
  let seq = 0;
  let peakLiveThreads = 0;
  let peakDbActive = 0;
  let pollCalls = 0;
  const launchedOrder: string[] = [];
  const launchCountByIssue = new Map<string, number>();
  const threads = new Map<string, { issueKey: string; branch: string; ticksLeft: number }>();

  const engine = new FactoryEngine(db, {
    now: () => clock,
    launchImplement: async (_tracker, run) => {
      const threadId = `thr-${++seq}`;
      const branch = `kestrel/${run.issueKey.toLowerCase()}-12345678`;
      launchedOrder.push(run.issueKey);
      launchCountByIssue.set(run.issueKey, (launchCountByIssue.get(run.issueKey) ?? 0) + 1);
      threads.set(threadId, { issueKey: run.issueKey, branch, ticksLeft: 1 });
      if (threads.size > peakLiveThreads) peakLiveThreads = threads.size;
      const dbStats = activeRunStats(db, "team");
      assert.equal(dbStats.duplicateIssues.length, 0);
      assert.ok(dbStats.total <= 4, `DB active ${dbStats.total} exceeded 4 during launch`);
      if (dbStats.total > peakDbActive) peakDbActive = dbStats.total;
      return { threadId, branch, worktreePath: `/tmp/wt/${run.issueKey}`, link: null };
    },
    pollThreads: async (threadIds): Promise<BulkThreadPollResult> => {
      pollCalls++;
      const map = new Map<string, BulkThreadSnapshot>();
      for (const id of threadIds) {
        const entry = threads.get(id);
        if (!entry) continue;
        if (entry.ticksLeft > 0) {
          entry.ticksLeft--;
          map.set(id, {
            threadId: id,
            status: "running",
            branch: entry.branch,
            pendingRequestCount: 0,
            updatedAt: new Date(clock).toISOString(),
            error: null,
          });
        } else {
          threads.delete(id);
          map.set(id, {
            threadId: id,
            status: "completed",
            branch: entry.branch,
            pendingRequestCount: 0,
            updatedAt: new Date(clock).toISOString(),
            error: null,
          });
        }
      }
      return { source: "sqlite", threads: map };
    },
    runVerify: async () => {
      const dbStats = activeRunStats(db, "team");
      assert.ok(dbStats.total <= 4, `DB active ${dbStats.total} exceeded 4 during verify`);
      if (dbStats.total > peakDbActive) peakDbActive = dbStats.total;
      return okVerify();
    },
    integratePr: async () => {
      const dbStats = activeRunStats(db, "team");
      assert.ok(dbStats.total <= 4, `DB active ${dbStats.total} exceeded 4 during integrate`);
      if (dbStats.total > peakDbActive) peakDbActive = dbStats.total;
      return { status: "merged", message: "Merged PR" };
    },
  });

  let ticks = 0;
  while (ticks < 200) {
    ticks++;
    clock += 1000;
    await engine.tick();
    const dbStats = activeRunStats(db, "team");
    assert.equal(dbStats.duplicateIssues.length, 0);
    assert.ok(dbStats.total <= 4, `DB active ${dbStats.total} exceeded 4 after tick ${ticks}`);
    if (dbStats.total > peakDbActive) peakDbActive = dbStats.total;
    const doneCount = tracker.issues().filter((i) => i.status === "Done").length;
    if (doneCount === 50) break;
  }

  assert.equal(tracker.issues().filter((i) => i.status === "Done").length, 50);
  assert.equal(launchedOrder.length, 50);
  assert.ok(peakLiveThreads <= 4 && peakLiveThreads >= 2, `peakLiveThreads=${peakLiveThreads}`);
  assert.ok(peakDbActive <= 4 && peakDbActive >= 2, `peakDbActive=${peakDbActive}`);
  assert.ok(pollCalls <= ticks, "pollThreads must run at most once per tick");

  for (const key of createdKeys) {
    assert.equal(launchCountByIssue.get(key), 1, `Duplicate launch for ${key}`);
  }

  // Verify priority ordering of launches: all 10 Urgent launch before any High, then Medium, Low, None.
  const launchedPriorities = launchedOrder.map((key) => tracker.get(key).priority);
  const rank = (p: Priority) => ["Urgent", "High", "Medium", "Low", "None"].indexOf(p);
  for (let i = 1; i < launchedPriorities.length; i++) {
    assert.ok(
      rank(launchedPriorities[i - 1]) <= rank(launchedPriorities[i]),
      `Priority inversion at index ${i}: ${launchedPriorities[i - 1]} before ${launchedPriorities[i]}`,
    );
  }
});

test("verify failure spawns retry with exact failure tail, passes on retry, and escalates when maxAttempts exhausted", async (t) => {
  const { db, tracker, create } = setupDb(t);
  tracker.saveFactory({
    project: null,
    mode: "running",
    autonomy: "auto_merge",
    maxConcurrency: 4,
    providerPool: ["codex/gpt-6.3-astra"],
    verifyCommand: "npm test",
    maxAttempts: 2,
  });

  const retryPassIssue = create("Fixes on attempt 2");
  const escalateIssue = create("Always fails verify");
  tracker.enqueueFactoryRuns({ keys: [retryPassIssue.key, escalateIssue.key] });

  let clock = Date.now();
  let seq = 0;
  const completedThreads = new Map<string, string>();
  const feedbackByIssue = new Map<string, Array<string | null>>();
  const verifyAttemptsByIssue = new Map<string, number>();
  const integratedIssues: string[] = [];

  const engine = new FactoryEngine(db, {
    now: () => clock,
    launchImplement: async (_tracker, run, _selection, retryFeedback) => {
      const list = feedbackByIssue.get(run.issueKey) ?? [];
      list.push(retryFeedback);
      feedbackByIssue.set(run.issueKey, list);
      const threadId = `thr-${++seq}`;
      const branch = `kestrel/${run.issueKey.toLowerCase()}-a1b2c3d4`;
      completedThreads.set(threadId, branch);
      return { threadId, branch, worktreePath: `/tmp/wt/${run.issueKey}`, link: null };
    },
    pollThreads: async (threadIds) => {
      const threads = new Map<string, BulkThreadSnapshot>();
      for (const id of threadIds) {
        const branch = completedThreads.get(id);
        if (!branch) continue;
        threads.set(id, {
          threadId: id,
          status: "completed",
          branch,
          pendingRequestCount: 0,
          updatedAt: new Date(clock).toISOString(),
          error: null,
        });
      }
      return { source: "sqlite", threads };
    },
    runVerify: async ({ cwd }) => {
      const key = cwd.split("/").at(-1) ?? "";
      const count = (verifyAttemptsByIssue.get(key) ?? 0) + 1;
      verifyAttemptsByIssue.set(key, count);
      if (key === retryPassIssue.key && count === 1) {
        return failVerify("TypeError in foo.ts");
      }
      if (key === escalateIssue.key) {
        return failVerify(`Persistent error on attempt ${count}`);
      }
      return okVerify("all green");
    },
    integratePr: async (_tracker, run) => {
      integratedIssues.push(run.issueKey);
      return { status: "merged", message: "Merged PR" };
    },
  });

  // Tick 1: dispatches attempt 1 for both issues.
  await engine.tick();
  assert.deepEqual(feedbackByIssue.get(retryPassIssue.key), [null]);
  assert.deepEqual(feedbackByIssue.get(escalateIssue.key), [null]);

  // Tick 2: completes attempt 1 -> verify fails for both -> spawns & dispatches attempt 2 with exact tail.
  clock += 1000;
  await engine.tick();
  assert.deepEqual(feedbackByIssue.get(retryPassIssue.key), [null, "TypeError in foo.ts"]);
  assert.deepEqual(feedbackByIssue.get(escalateIssue.key), [null, "Persistent error on attempt 1"]);

  // Tick 3: completes attempt 2 -> retryPassIssue verifies green & merges; escalateIssue fails again -> needs_human.
  clock += 1000;
  await engine.tick();

  assert.equal(tracker.get(retryPassIssue.key).status, "Done");
  assert.deepEqual(integratedIssues, [retryPassIssue.key]);

  const escalated = tracker.get(escalateIssue.key);
  const escalatedRun = tracker.latestFactoryRun(escalateIssue.key);
  assert.equal(escalated.status, "In review");
  assert.equal(escalatedRun?.status, "needs_human");
  assert.equal(escalatedRun?.attempt, 2);
  assert.equal(escalatedRun?.error, "Persistent error on attempt 2");
  const snap = engine.snapshot(tracker);
  assert.equal(snap.cards.find((c) => c.issue.key === escalateIssue.key)?.lane, "needs_human");
  assert.ok(tracker.state().alerts.some((a) => a.key === escalateIssue.key));
});

test("provider rate-limit puts primary in cooldown and next tick fails over to fallback provider without burning attempts", async (t) => {
  const { db, tracker, create } = setupDb(t);
  tracker.saveFactory({
    project: null,
    mode: "running",
    autonomy: "auto_merge",
    maxConcurrency: 4,
    providerPool: ["codex/gpt-6.3-astra", "claudeAgent/claude-opus-5-6"],
    verifyCommand: "",
    maxAttempts: 2,
  });

  const issue = create("Needs failover");
  tracker.enqueueFactoryRuns({ keys: [issue.key] });

  let clock = Date.now();
  let seq = 0;
  const selections: string[] = [];
  const threadStatuses = new Map<string, { status: string; error: string | null; branch: string }>();

  const engine = new FactoryEngine(db, {
    now: () => clock,
    launchImplement: async (_tracker, run, selection) => {
      selections.push(selection);
      const threadId = `thr-${++seq}`;
      const branch = `kestrel/${run.issueKey.toLowerCase()}-feedface`;
      if (selection.startsWith("codex/")) {
        threadStatuses.set(threadId, {
          status: "Rate limited",
          error: "429 Too many requests",
          branch,
        });
      } else {
        threadStatuses.set(threadId, {
          status: "completed",
          error: null,
          branch,
        });
      }
      return { threadId, branch, worktreePath: null, link: null };
    },
    pollThreads: async (threadIds) => {
      const threads = new Map<string, BulkThreadSnapshot>();
      for (const id of threadIds) {
        const entry = threadStatuses.get(id);
        if (!entry) continue;
        threads.set(id, {
          threadId: id,
          status: entry.status,
          branch: entry.branch,
          pendingRequestCount: 0,
          updatedAt: new Date(clock).toISOString(),
          error: entry.error,
        });
      }
      return { source: "sqlite", threads };
    },
    integratePr: async () => ({ status: "merged", message: "Merged PR" }),
  });

  // Tick 1: launches on primary codex.
  await engine.tick();
  assert.deepEqual(selections, ["codex/gpt-6.3-astra"]);

  // Tick 2: polls Rate limited -> puts codex in cooldown, run moves to retry_wait with attempt still 1.
  clock += 1000;
  await engine.tick();
  assert.equal(engine.pool.isAvailable("codex", clock), false);
  assert.equal(engine.pool.isAvailable("claudeAgent", clock), true);
  const afterRateLimit = tracker.latestFactoryRun(issue.key);
  assert.equal(afterRateLimit?.status, "retry_wait");
  assert.equal(afterRateLimit?.attempt, 1);
  assert.equal(
    engine.snapshot(tracker).telemetry.providers.find((p) => p.provider === "codex")?.status,
    "cooldown",
  );

  // Tick 3: automatically fails over to claudeAgent without advancing past cooldown.
  clock += 1000;
  await engine.tick();
  assert.deepEqual(selections, ["codex/gpt-6.3-astra", "claudeAgent/claude-opus-5-6"]);
  assert.equal(tracker.latestFactoryRun(issue.key)?.provider, "claudeAgent");

  // Tick 4: completes on claudeAgent and merges.
  clock += 1000;
  await engine.tick();
  assert.equal(tracker.get(issue.key).status, "Done");
});

test("serialized per-repo merge queue runs at most 1 integrate per project while parallelizing across projects", async (t) => {
  const { db, tracker, create } = setupDb(t);
  tracker.saveFactory({
    project: null,
    mode: "running",
    autonomy: "auto_merge",
    maxConcurrency: 10,
    providerPool: ["codex/gpt-6.3-astra"],
    verifyCommand: "npm test",
    maxAttempts: 3,
  });

  const kesIssues = Array.from({ length: 5 }, (_, i) => create(`KES task ${i + 1}`, { project: "KES" }));
  const webIssues = Array.from({ length: 3 }, (_, i) => create(`WEB task ${i + 1}`, { project: "WEB" }));
  tracker.enqueueFactoryRuns({
    keys: [...kesIssues.map((i) => i.key), ...webIssues.map((i) => i.key)],
    stage: "verify",
  });

  const inFlightByProject = new Map<string, number>();
  const peakByProject = new Map<string, number>();
  let totalInFlight = 0;
  let peakTotalInFlight = 0;

  const engine = new FactoryEngine(db, {
    runVerify: async () => okVerify(),
    integratePr: async (trk, run) => {
      const project = trk.get(run.issueKey).project;
      const curProj = (inFlightByProject.get(project) ?? 0) + 1;
      inFlightByProject.set(project, curProj);
      peakByProject.set(project, Math.max(peakByProject.get(project) ?? 0, curProj));
      totalInFlight++;
      peakTotalInFlight = Math.max(peakTotalInFlight, totalInFlight);

      // Yield briefly so concurrent cross-project integrates overlap in flight.
      await new Promise((resolve) => setTimeout(resolve, 15));

      inFlightByProject.set(project, (inFlightByProject.get(project) ?? 1) - 1);
      totalInFlight--;
      return { status: "merged", message: `Merged ${run.issueKey}` };
    },
  });

  for (let tick = 0; tick < 10; tick++) {
    await engine.tick();
    const done = tracker.issues().filter((i) => i.status === "Done").length;
    if (done === 8) break;
  }

  assert.equal(tracker.issues().filter((i) => i.status === "Done").length, 8);
  assert.equal(peakByProject.get("KES"), 1, "KES integrate must serialize at 1");
  assert.equal(peakByProject.get("WEB"), 1, "WEB integrate must serialize at 1");
  assert.equal(peakTotalInFlight, 2, "KES and WEB must integrate in parallel");
});

test("integrate waiting polls after 30s and dirty spawns deconflict then re-verifies and merges", async (t) => {
  const { db, tracker, create } = setupDb(t);
  tracker.saveFactory({
    project: null,
    mode: "running",
    autonomy: "auto_merge",
    maxConcurrency: 4,
    providerPool: ["codex/gpt-6.3-astra"],
    verifyCommand: "npm test",
    maxAttempts: 3,
  });

  const waitIssue = create("Waits for CI");
  const dirtyIssue = create("Needs deconflict");
  tracker.enqueueFactoryRuns({ keys: [waitIssue.key], stage: "integrate" });
  tracker.enqueueFactoryRuns({ keys: [dirtyIssue.key], stage: "integrate" });

  // Place dirtyIssue in WEB so both integrate on the same tick.
  const webDirty = create("Web dirty", { project: "WEB" });
  tracker.cancelActiveRuns(dirtyIssue.key);
  tracker.enqueueFactoryRuns({ keys: [webDirty.key], stage: "integrate" });

  let clock = Date.now();
  let waitAttempts = 0;
  let dirtyAttempts = 0;
  let deconflictCalls = 0;
  let verifyCalls = 0;
  const deconflictThreads = new Map<string, string>();

  const engine = new FactoryEngine(db, {
    now: () => clock,
    integratePr: async (_tracker, run) => {
      if (run.issueKey === waitIssue.key) {
        waitAttempts++;
        if (waitAttempts === 1) {
          return { status: "waiting", message: "Waiting for GitHub checks." };
        }
        return { status: "merged", message: "Checks passed and merged." };
      }
      dirtyAttempts++;
      if (dirtyAttempts === 1) {
        return { status: "dirty", message: "Merge conflict with main." };
      }
      return { status: "merged", message: "Merged after deconflict." };
    },
    deconflictPr: async (_tracker, run) => {
      deconflictCalls++;
      const threadId = `deconflict-${deconflictCalls}`;
      const branch = `kestrel/${run.issueKey.toLowerCase()}-11112222`;
      deconflictThreads.set(threadId, branch);
      return { threadId, branch };
    },
    pollThreads: async (threadIds) => {
      const threads = new Map<string, BulkThreadSnapshot>();
      for (const id of threadIds) {
        const branch = deconflictThreads.get(id);
        if (!branch) continue;
        threads.set(id, {
          threadId: id,
          status: "completed",
          branch,
          pendingRequestCount: 0,
          updatedAt: new Date(clock).toISOString(),
          error: null,
        });
      }
      return { source: "sqlite", threads };
    },
    runVerify: async () => {
      verifyCalls++;
      return okVerify();
    },
  });

  // Tick 1: waitIssue gets waiting (+30s); webDirty gets dirty -> spawns & dispatches deconflict.
  await engine.tick();
  assert.equal(tracker.latestFactoryRun(waitIssue.key)?.status, "retry_wait");
  assert.equal(deconflictCalls, 1);
  assert.equal(tracker.latestFactoryRun(webDirty.key)?.stage, "deconflict");
  assert.equal(tracker.latestFactoryRun(webDirty.key)?.status, "running");

  // Tick 2 (+10s): waitIssue still not due; webDirty deconflict completes -> verify -> integrates & merges!
  clock += 10_000;
  await engine.tick();
  assert.equal(waitAttempts, 1, "waitIssue should not re-poll before 30s");
  assert.equal(verifyCalls, 1, "deconflict must re-run verify when verifyCommand is configured");
  assert.equal(tracker.get(webDirty.key).status, "Done");

  // Tick 3 (+25s -> total +35s): waitIssue is now due -> integrates & merges!
  clock += 25_000;
  await engine.tick();
  assert.equal(waitAttempts, 2);
  assert.equal(tracker.get(waitIssue.key).status, "Done");
});

test("imported issue security guard blocks auto-merge until allowImportedAutoMerge is enabled", async (t) => {
  const { db, tracker, create } = setupDb(t);
  tracker.saveFactory({
    project: "KES",
    mode: "running",
    autonomy: "auto_merge",
    maxConcurrency: 4,
    providerPool: ["codex/gpt-6.3-astra"],
    verifyCommand: "",
    allowImportedAutoMerge: false,
  });

  const imported = create("External GitHub issue");
  db.prepare("UPDATE issues SET source=? WHERE key=?").run(
    "https://github.com/org/repo/issues/99",
    imported.key,
  );
  tracker.enqueueFactoryRuns({ keys: [imported.key] });

  let integrateCalls = 0;
  let seq = 0;
  const doneThreads = new Map<string, string>();

  const engine = new FactoryEngine(db, {
    launchImplement: async (_tracker, run) => {
      const threadId = `thr-${++seq}`;
      const branch = `kestrel/${run.issueKey.toLowerCase()}-99999999`;
      doneThreads.set(threadId, branch);
      return { threadId, branch, worktreePath: null, link: null };
    },
    pollThreads: async (ids) => {
      const threads = new Map<string, BulkThreadSnapshot>();
      for (const id of ids) {
        const branch = doneThreads.get(id);
        if (!branch) continue;
        threads.set(id, {
          threadId: id,
          status: "completed",
          branch,
          pendingRequestCount: 0,
          updatedAt: new Date().toISOString(),
          error: null,
        });
      }
      return { source: "sqlite", threads };
    },
    integratePr: async () => {
      integrateCalls++;
      return { status: "merged", message: "Merged PR" };
    },
  });

  // Tick 1: dispatches implement.
  await engine.tick();
  // Tick 2: implement finishes -> security guard blocks auto-merge and stops in needs_human.
  await engine.tick();
  assert.equal(integrateCalls, 0);
  assert.equal(tracker.get(imported.key).status, "In review");
  assert.equal(tracker.latestFactoryRun(imported.key)?.status, "needs_human");
  assert.equal(
    engine.snapshot(tracker).cards.find((c) => c.issue.key === imported.key)?.lane,
    "needs_human",
  );

  // Even forcing direct integrate enqueue stays blocked while allowImportedAutoMerge is false.
  tracker.enqueueFactoryRuns({ keys: [imported.key], stage: "integrate" });
  await engine.tick();
  assert.equal(integrateCalls, 0);
  assert.equal(tracker.latestFactoryRun(imported.key)?.status, "needs_human");
  assert.match(
    tracker.latestFactoryRun(imported.key)?.error ?? "",
    /Imported GitHub issues require human review before merge/,
  );

  // Enabling allowImportedAutoMerge permits integration via promote_merge.
  tracker.saveFactory({
    project: "KES",
    mode: "running",
    autonomy: "auto_merge",
    maxConcurrency: 4,
    providerPool: ["codex/gpt-6.3-astra"],
    verifyCommand: "",
    allowImportedAutoMerge: true,
  });
  await engine.performAction(tracker, { action: "promote_merge", key: imported.key });
  assert.equal(integrateCalls, 1);
  assert.equal(tracker.get(imported.key).status, "Done");
});

test("draining finishes active runs without starting new queued runs, budget guard and paused block launches, and stopAll aborts active verify", async (t) => {
  const { db, tracker, create } = setupDb(t);
  tracker.saveFactory({
    project: null,
    mode: "running",
    autonomy: "auto_merge",
    maxConcurrency: 4,
    providerPool: ["codex/gpt-6.3-astra"],
    verifyCommand: "npm test",
    dailyBudgetUsd: 10,
  });

  const activeIssue = create("Already running");
  const queuedIssue = create("Stays queued while draining");
  const budgetIssue = create("Blocked by budget");

  let clock = Date.now();
  let spendTodayUsd = 2;
  const usageReadsByWorkspace = new Map<Workspace, number>();
  let seq = 0;
  const launchedKeys: string[] = [];
  const finishableThreads = new Set<string>();
  const threadBranch = new Map<string, string>();
  const stoppedTargets: StopTarget[] = [];
  const changeEvents: Array<Workspace | "all"> = [];

  let verifyStartedResolve: (() => void) | null = null;
  const verifyStarted = new Promise<void>((resolve) => {
    verifyStartedResolve = resolve;
  });
  let verifyAborted = false;
  let holdVerify = false;

  const engine = new FactoryEngine(db, {
    now: () => clock,
    readUsageLimits: async (ws) => {
      usageReadsByWorkspace.set(ws, (usageReadsByWorkspace.get(ws) ?? 0) + 1);
      return { spendTodayUsd, limits: [] };
    },
    launchImplement: async (_tracker, run) => {
      launchedKeys.push(run.issueKey);
      const threadId = `thr-${++seq}`;
      const branch = `kestrel/${run.issueKey.toLowerCase()}-1234abcd`;
      threadBranch.set(threadId, branch);
      return { threadId, branch, worktreePath: `/tmp/wt/${run.issueKey}`, link: null };
    },
    pollThreads: async (ids) => {
      const threads = new Map<string, BulkThreadSnapshot>();
      for (const id of ids) {
        const branch = threadBranch.get(id) ?? null;
        threads.set(id, {
          threadId: id,
          status: finishableThreads.has(id) ? "completed" : "running",
          branch,
          pendingRequestCount: 0,
          updatedAt: new Date(clock).toISOString(),
          error: null,
        });
      }
      return { source: "sqlite", threads };
    },
    runVerify: async ({ signal }) => {
      if (!holdVerify) return okVerify();
      verifyStartedResolve?.();
      return await new Promise<VerifyResult>((resolve) => {
        if (signal?.aborted) {
          verifyAborted = true;
          resolve({
            ok: false,
            exitCode: null,
            timedOut: false,
            aborted: true,
            durationMs: 1,
            outputTail: "",
          });
          return;
        }
        signal?.addEventListener(
          "abort",
          () => {
            verifyAborted = true;
            resolve({
              ok: false,
              exitCode: null,
              timedOut: false,
              aborted: true,
              durationMs: 5,
              outputTail: "",
            });
          },
          { once: true },
        );
      });
    },
    integratePr: async () => ({ status: "merged", message: "Merged PR" }),
    stopSessions: async (_tracker, targets) => {
      stoppedTargets.push(...targets);
      return { failures: [] };
    },
    onChange: (ws) => changeEvents.push(ws),
  });

  // 1. Start activeIssue in running mode.
  tracker.enqueueFactoryRuns({ keys: [activeIssue.key] });
  await engine.tick();
  assert.deepEqual(launchedKeys, [activeIssue.key]);
  assert.equal(usageReadsByWorkspace.get("team"), 1);

  // 2. Switch to draining, enqueue queuedIssue, and complete activeIssue's T3 thread.
  tracker.setFactoryMode(null, "draining");
  tracker.enqueueFactoryRuns({ keys: [queuedIssue.key] });
  finishableThreads.add("thr-1");
  clock += 5_000;
  await engine.tick();

  // Usage refresh throttled (< 60s).
  assert.equal(usageReadsByWorkspace.get("team"), 1);
  // Active issue drained cleanly through verify + integrate to Done, while queuedIssue stayed queued!
  assert.equal(tracker.get(activeIssue.key).status, "Done");
  assert.equal(tracker.latestFactoryRun(queuedIssue.key)?.status, "queued");
  assert.deepEqual(launchedKeys, [activeIssue.key]);

  // 3. Switch to paused -> verify nothing starts.
  tracker.setFactoryMode(null, "paused");
  await engine.tick();
  assert.equal(tracker.latestFactoryRun(queuedIssue.key)?.status, "queued");

  // 4. Switch back to running with daily budget exceeded -> blocks new LLM dispatches.
  spendTodayUsd = 10;
  clock += 65_000;
  tracker.setFactoryMode(null, "running");
  tracker.enqueueFactoryRuns({ keys: [budgetIssue.key] });
  await engine.tick();
  assert.equal(usageReadsByWorkspace.get("team"), 2);
  assert.equal(tracker.latestFactoryRun(queuedIssue.key)?.status, "queued");
  assert.equal(tracker.latestFactoryRun(budgetIssue.key)?.status, "queued");

  // 5. stopAll() aborts an actively running verify command, cancels queued runs, pauses mode, and stops T3 sessions.
  const verifyIssue = create("Long verify aborted by stopAll");
  const sessionIssue = create("Active session stopped by stopAll", {
    status: "In progress",
    assignee: "AI",
  });
  db.prepare(
    "INSERT INTO resolution_sessions(key,thread,status,branch,started,model) VALUES(?,'thr-live','running','kestrel/kes-99-aaaaaaaa',?,'codex/gpt-6.3-astra')",
  ).run(sessionIssue.key, new Date(clock).toISOString());

  holdVerify = true;
  tracker.enqueueFactoryRuns({ keys: [verifyIssue.key], stage: "verify" });
  const inFlightTick = engine.tick();
  await verifyStarted;

  const stopRes = await engine.stopAll(tracker);
  await inFlightTick;

  assert.equal(verifyAborted, true, "stopAll must abort active verify AbortController");
  assert.equal(tracker.factoryConfig(null).mode, "paused");
  assert.equal(tracker.latestFactoryRun(verifyIssue.key)?.status, "canceled");
  assert.equal(tracker.latestFactoryRun(queuedIssue.key)?.status, "canceled");
  assert.equal(tracker.latestFactoryRun(budgetIssue.key)?.status, "canceled");
  assert.ok(stopRes.stopped >= 3);
  assert.deepEqual(stopRes.failures, []);
  assert.ok(
    stoppedTargets.some((target) => target.key === sessionIssue.key && target.target === "session"),
  );
  assert.ok(changeEvents.includes("team"));
});

test("review stage, expired lease recovery, blocked issues, single-flight tick, cron hook, and performAction lanes", async (t) => {
  const { db, tracker, create } = setupDb(t);
  tracker.saveFactory({
    project: null,
    mode: "running",
    autonomy: "supervised",
    maxConcurrency: 4,
    providerPool: ["codex/gpt-6.3-astra", "claudeAgent/claude-opus-5-6"],
    verifyCommand: "",
    reviewModel: "claudeAgent/claude-opus-5-6",
    maxAttempts: 2,
  });

  // 1. Blocked issue does not dispatch until blocker is Done.
  const blocker = create("Blocker");
  const blocked = create("Blocked work", { blockedBy: blocker.key });
  tracker.enqueueFactoryRuns({ keys: [blocked.key] });

  // 2. Review failure retries implement, second review passes, supervised mode stops in In review.
  const reviewed = create("Reviewed work");
  tracker.enqueueFactoryRuns({ keys: [reviewed.key] });

  let clock = Date.now();
  let seq = 0;
  let cronCalls = 0;
  let reviewCalls = 0;
  let pollCalls = 0;
  const launched: string[] = [];
  const reviewModels: string[] = [];
  const threads = new Map<string, string>();

  const deps: FactoryEngineDeps = {
    now: () => clock,
    runDueCrons: async () => {
      cronCalls++;
    },
    launchImplement: async (_tracker, run) => {
      launched.push(run.issueKey);
      await new Promise((resolve) => setTimeout(resolve, 10));
      const threadId = `thr-${++seq}`;
      const branch = `kestrel/${run.issueKey.toLowerCase()}-12345678`;
      threads.set(threadId, branch);
      return { threadId, branch, worktreePath: null, link: null };
    },
    pollThreads: async (ids) => {
      pollCalls++;
      const map = new Map<string, BulkThreadSnapshot>();
      for (const id of ids) {
        const branch = threads.get(id);
        if (!branch) continue;
        map.set(id, {
          threadId: id,
          status: "completed",
          branch,
          pendingRequestCount: 0,
          updatedAt: new Date(clock).toISOString(),
          error: null,
        });
      }
      return { source: "sqlite", threads: map };
    },
    launchReview: async (_tracker, _run, selection) => {
      reviewCalls++;
      reviewModels.push(selection);
      if (reviewCalls === 1) {
        return { ok: false, summary: "Missing edge-case test", costUsd: 0.4 };
      }
      return { ok: true, summary: "Looks solid", costUsd: 0.3 };
    },
  };

  const engine = new FactoryEngine(db, deps);

  // Single-flight guard: two concurrent tick() calls share one execution.
  await Promise.all([engine.tick(), engine.tick()]);
  assert.deepEqual(
    launched,
    [reviewed.key],
    "Blocked issue must not launch and concurrent ticks must coalesce",
  );
  assert.equal(cronCalls, 1);

  // Tick 2: implement passes -> review #1 fails -> spawns & launches attempt 2 implement.
  clock += 1000;
  await engine.tick();
  assert.equal(reviewCalls, 1);
  assert.deepEqual(reviewModels, ["claudeAgent/claude-opus-5-6"]);
  assert.equal(tracker.latestFactoryRun(reviewed.key)?.stage, "implement");
  assert.equal(tracker.latestFactoryRun(reviewed.key)?.attempt, 2);

  // Tick 3: attempt 2 completes -> review #2 passes -> supervised mode moves issue to In review.
  clock += 1000;
  await engine.tick();
  assert.equal(reviewCalls, 2);
  assert.equal(tracker.get(reviewed.key).status, "In review");
  assert.equal(tracker.latestFactoryRun(reviewed.key)?.status, "passed");
  assert.equal(
    engine.snapshot(tracker).cards.find((c) => c.issue.key === reviewed.key)?.lane,
    "needs_human",
  );

  // 3. Unblock blocker -> blocked issue now dispatches!
  tracker.update({ key: blocker.key, version: blocker.version, changes: { status: "Done" } });
  clock += 1000;
  await engine.tick();
  assert.ok(launched.includes(blocked.key));

  // 4. Expired lease recovery: attempt < maxAttempts -> retry_wait; attempt >= maxAttempts -> needs_human.
  tracker.setFactoryMode(null, "paused");
  const leaseRecoverIssue = create("Lease recovers");
  const leaseEscalateIssue = create("Lease escalates");
  const [r1, r2] = tracker.enqueueFactoryRuns({
    keys: [leaseRecoverIssue.key, leaseEscalateIssue.key],
  });
  const l1 = tracker.leaseFactoryRun(r1.id, 60_000);
  const l2 = tracker.leaseFactoryRun(r2.id, 60_000);
  assert.ok(l1 && l2);
  tracker.updateFactoryRun(l2.id, { attempt: 2, maxAttempts: 2 }, l2.leaseUntil);
  clock = Math.max(l1.leaseUntil, l2.leaseUntil) + 1000;
  await engine.tick();
  assert.equal(tracker.latestFactoryRun(leaseRecoverIssue.key)?.status, "retry_wait");
  assert.equal(tracker.latestFactoryRun(leaseRecoverIssue.key)?.attempt, 2);
  assert.equal(tracker.latestFactoryRun(leaseEscalateIssue.key)?.status, "needs_human");

  // 5. performAction: move_lane shipped rejects T3-backed unmerged issue, allows local non-T3 issue.
  await assert.rejects(
    () => engine.performAction(tracker, { action: "move_lane", key: reviewed.key, lane: "shipped" }),
    (err: unknown) => err instanceof Problem && err.status === 409,
  );
  const localOnly = create("Manual local task");
  await engine.performAction(tracker, { action: "move_lane", key: localOnly.key, lane: "shipped" });
  assert.equal(tracker.get(localOnly.key).status, "Done");

  // promote_merge rejects an issue with no completed work or review.
  const freshUnstarted = create("Not started yet");
  await assert.rejects(
    () => engine.performAction(tracker, { action: "promote_merge", key: freshUnstarted.key }),
    (err: unknown) => err instanceof Problem && err.status === 409,
  );

  // retry resets needs_human issue back to queued attempt 1.
  await engine.performAction(tracker, { action: "retry", key: leaseEscalateIssue.key });
  assert.equal(tracker.latestFactoryRun(leaseEscalateIssue.key)?.stage, "implement");
  assert.equal(tracker.latestFactoryRun(leaseEscalateIssue.key)?.attempt, 1);
  assert.equal(tracker.latestFactoryRun(leaseEscalateIssue.key)?.status, "queued");

  // cancel marks active runs canceled.
  await engine.performAction(tracker, { action: "cancel", key: leaseEscalateIssue.key });
  assert.equal(tracker.latestFactoryRun(leaseEscalateIssue.key)?.status, "canceled");

  // All remaining move_lane actions: queue, verifying, needs_human, and shipped with Merged PR.
  const laneIssue = create("Drag across lanes");
  await engine.performAction(tracker, { action: "move_lane", key: laneIssue.key, lane: "queue" });
  assert.equal(tracker.latestFactoryRun(laneIssue.key)?.stage, "implement");
  assert.equal(tracker.latestFactoryRun(laneIssue.key)?.status, "queued");

  await engine.performAction(tracker, { action: "move_lane", key: laneIssue.key, lane: "verifying" });
  assert.equal(tracker.latestFactoryRun(laneIssue.key)?.stage, "verify");

  await engine.performAction(tracker, { action: "move_lane", key: laneIssue.key, lane: "needs_human" });
  assert.equal(tracker.get(laneIssue.key).status, "In review");
  assert.equal(tracker.latestFactoryRun(laneIssue.key)?.status, "needs_human");

  const mergedPrIssue = create("PR already merged", { status: "In review", assignee: "AI" });
  db.prepare(
    "INSERT INTO pull_requests(key,repo,branch,sha,number,status,message) VALUES(?,'acme/repo','kestrel/kes-99-abcdef01',?,7,'Merged','PR #7 merged into main.')",
  ).run(mergedPrIssue.key, "a".repeat(40));
  await engine.performAction(tracker, { action: "move_lane", key: mergedPrIssue.key, lane: "shipped" });
  assert.equal(tracker.get(mergedPrIssue.key).status, "Done");
  assert.ok(pollCalls >= 2);
});

test("reconciles Waiting for input, Out of credits, Failed retries, usage limit cooldowns, secret check failures, and project-scoped stopAll", async (t) => {
  const { db, tracker, create } = setupDb(t);
  tracker.saveFactory({
    project: "KES",
    mode: "running",
    autonomy: "auto_merge",
    maxConcurrency: 4,
    providerPool: ["codex/gpt-6.3-astra", "claudeAgent/claude-opus-5-6"],
    verifyCommand: "",
    maxAttempts: 2,
  });
  tracker.saveFactory({
    project: "WEB",
    mode: "running",
    autonomy: "auto_merge",
    maxConcurrency: 4,
    providerPool: ["codex/gpt-6.3-astra", "claudeAgent/claude-opus-5-6"],
    verifyCommand: "",
    reviewModel: "claudeAgent/claude-opus-5-6",
    maxAttempts: 2,
  });
  // Connect a synthetic path on WEB so inspectWorktree runs during review.
  db.prepare("UPDATE projects SET path='/tmp/fake-web-repo' WHERE key='WEB'").run();

  let clock = Date.now();
  let seq = 0;
  let pollSource: BulkThreadPollResult["source"] = "sqlite";
  const threadOutcomes = new Map<string, { status: string; error: string | null; branch: string }>();
  const selectionsByIssue = new Map<string, string[]>();
  const usageLimits: UsageLimit[] = [];
  let stopResult: { authorize: string } | { failures: { key: string; message: string }[] } = {
    failures: [],
  };

  const engine = new FactoryEngine(db, {
    now: () => clock,
    readUsageLimits: async () => ({ spendTodayUsd: 0, limits: usageLimits }),
    launchImplement: async (_tracker, run, selection) => {
      const list = selectionsByIssue.get(run.issueKey) ?? [];
      list.push(selection);
      selectionsByIssue.set(run.issueKey, list);
      const threadId = `edge-thr-${++seq}`;
      const branch = `kestrel/${run.issueKey.toLowerCase()}-12345678`;
      return { threadId, branch, worktreePath: null, link: null };
    },
    pollThreads: async (ids) => {
      if (pollSource !== "sqlite") return { source: pollSource, threads: new Map() };
      const threads = new Map<string, BulkThreadSnapshot>();
      for (const id of ids) {
        const entry = threadOutcomes.get(id);
        if (!entry) continue;
        threads.set(id, {
          threadId: id,
          status: entry.status,
          branch: entry.branch,
          pendingRequestCount: entry.status === "Waiting for input" ? 1 : 0,
          updatedAt: new Date(clock).toISOString(),
          error: entry.error,
        });
      }
      return { source: "sqlite", threads };
    },
    inspectWorktree: async () => {
      throw new Problem("The changes include potential secrets: AWS access key at src/cfg.ts:4.");
    },
    integratePr: async () => ({ status: "merged", message: "Merged" }),
    stopSessions: async () => stopResult,
  });

  // 1. Waiting for input, Out of credits failover, and Failed retry + escalation.
  const waitingIssue = create("Waiting for human", { project: "KES" });
  const creditsIssue = create("Out of credits failover", { project: "KES" });
  const failedIssue = create("Fails twice on T3", { project: "KES" });
  tracker.enqueueFactoryRuns({ keys: [waitingIssue.key, creditsIssue.key, failedIssue.key] });

  await engine.tick();
  const tWait = tracker.latestFactoryRun(waitingIssue.key)?.threadId ?? "";
  const tCred = tracker.latestFactoryRun(creditsIssue.key)?.threadId ?? "";
  const tFail = tracker.latestFactoryRun(failedIssue.key)?.threadId ?? "";

  // Missing T3 SQLite source keeps runs intact without crashing.
  pollSource = "missing";
  await engine.tick();
  assert.equal(tracker.latestFactoryRun(waitingIssue.key)?.status, "running");

  pollSource = "sqlite";
  threadOutcomes.set(tWait, { status: "Waiting for input", error: "Approve tool call?", branch: "b1" });
  threadOutcomes.set(tCred, { status: "Out of credits", error: "Quota depleted", branch: "b2" });
  threadOutcomes.set(tFail, { status: "Failed", error: "Worker crashed", branch: "b3" });

  clock += 1000;
  await engine.tick();
  assert.equal(tracker.latestFactoryRun(waitingIssue.key)?.status, "needs_human");
  assert.equal(tracker.latestFactoryRun(creditsIssue.key)?.status, "retry_wait");
  assert.equal(tracker.latestFactoryRun(creditsIssue.key)?.attempt, 1);
  assert.equal(
    engine.snapshot(tracker).telemetry.providers.find((p) => p.provider === "codex")?.status,
    "exhausted",
  );
  assert.equal(tracker.latestFactoryRun(failedIssue.key)?.status, "retry_wait");
  assert.equal(tracker.latestFactoryRun(failedIssue.key)?.attempt, 2);

  // Next tick fails over creditsIssue to claudeAgent; failedIssue waits for 15s backoff first.
  clock += 2000;
  await engine.tick();
  assert.deepEqual(selectionsByIssue.get(creditsIssue.key), [
    "codex/gpt-6.3-astra",
    "claudeAgent/claude-opus-5-6",
  ]);
  assert.equal(tracker.latestFactoryRun(failedIssue.key)?.status, "retry_wait");

  // Advance past backoff -> failedIssue launches attempt 2 -> fails again -> escalates to needs_human.
  clock += 20_000;
  await engine.tick();
  const tFail2 = tracker.latestFactoryRun(failedIssue.key)?.threadId ?? "";
  assert.ok(tFail2 && tFail2 !== tFail);
  threadOutcomes.set(tFail2, { status: "Stopped", error: "Aborted again", branch: "b3" });
  clock += 1000;
  await engine.tick();
  assert.equal(tracker.latestFactoryRun(failedIssue.key)?.status, "needs_human");

  // 2. inspectWorktree secret detection fails review stage cleanly to needs_human.
  const secretIssue = create("Leaked secret in review", { project: "WEB" });
  tracker.enqueueFactoryRuns({ keys: [secretIssue.key], stage: "review" });
  clock += 1000;
  await engine.tick();
  assert.equal(tracker.latestFactoryRun(secretIssue.key)?.status, "needs_human");
  assert.match(tracker.latestFactoryRun(secretIssue.key)?.error ?? "", /potential secrets/);

  // 3. Usage limit ingestion (>=98% used with future reset) steers new dispatches away from saturated provider.
  clock += 35 * 60_000;
  assert.equal(engine.pool.isAvailable("codex", clock), true);
  const webUsageIssue = create("Usage limit cooldown test", { project: "WEB" });
  usageLimits.push({
    provider: "codex",
    pool: "primary",
    minutes: 300,
    usedPercent: 99,
    resetsAt: new Date(clock + 15 * 60_000).toISOString(),
    observedAt: new Date(clock).toISOString(),
  });
  tracker.enqueueFactoryRuns({ keys: [webUsageIssue.key] });
  await engine.tick();
  assert.equal(engine.pool.isAvailable("codex", clock), false);
  assert.deepEqual(selectionsByIssue.get(webUsageIssue.key), ["claudeAgent/claude-opus-5-6"]);

  // 4. Project-scoped stopAll pauses and cancels KES without touching WEB, and forwards authorize.
  const kesQueued = create("KES queued", { project: "KES" });
  const webQueued = create("WEB queued", { project: "WEB" });
  tracker.enqueueFactoryRuns({ keys: [kesQueued.key, webQueued.key] });
  db.prepare(
    "INSERT INTO resolution_sessions(key,thread,status,branch,started,model) VALUES(?,'thr-auth','running','kestrel/kes-77-12345678',?,'codex/gpt-6.3-astra')",
  ).run(kesQueued.key, new Date(clock).toISOString());
  stopResult = { authorize: "http://127.0.0.1:9999/oauth" };

  const scopedStop = await engine.stopAll(tracker, "KES");
  assert.equal(scopedStop.authorize, "http://127.0.0.1:9999/oauth");
  assert.equal(tracker.factoryConfig("KES").mode, "paused");
  assert.equal(tracker.factoryConfig("WEB").mode, "running");
  assert.equal(tracker.latestFactoryRun(kesQueued.key)?.status, "canceled");
  assert.equal(tracker.latestFactoryRun(webQueued.key)?.status, "queued");
});

test("200-issue simulated soak test drains cleanly across 3 projects with rate limits, verify retries, and bounded WIP", async (t) => {
  const { db, tracker, create } = setupDb(t, true);

  tracker.saveFactory({
    project: null,
    mode: "running",
    autonomy: "auto_merge",
    maxConcurrency: 12,
    providerPool: ["codex/gpt-6.3-astra", "claudeAgent/claude-opus-5-6", "antigravity/gemini-4-neon"],
    verifyCommand: "npm test",
    maxAttempts: 4,
  });
  for (const proj of ["KES", "WEB", "INF"] as const) {
    tracker.saveFactory({
      project: proj,
      mode: "running",
      autonomy: "auto_merge",
      maxConcurrency: 6,
      providerPool: ["codex/gpt-6.3-astra", "claudeAgent/claude-opus-5-6", "antigravity/gemini-4-neon"],
      verifyCommand: "npm test",
      maxAttempts: 4,
    });
  }

  const projects = ["KES", "WEB", "INF"] as const;
  const allPriorities: Priority[] = ["Urgent", "High", "Medium", "Low", "None"];
  const allKeys: string[] = [];
  for (let i = 0; i < 200; i++) {
    const issue = create(`Soak issue ${i + 1}`, {
      project: projects[i % projects.length],
      priority: allPriorities[i % allPriorities.length],
    });
    allKeys.push(issue.key);
  }
  tracker.enqueueFactoryRuns({ keys: allKeys });

  let clock = Date.now();
  let seq = 0;
  let peakWorkspaceActive = 0;
  const peakProjectActive = new Map<string, number>();
  const peakIntegrateByProject = new Map<string, number>();
  const activeIntegrateByProject = new Map<string, number>();
  let rateLimitEvents = 0;
  let verifyRetryEvents = 0;
  let deconflictEvents = 0;

  const liveThreads = new Map<
    string,
    {
      issueKey: string;
      stage: "implement" | "deconflict";
      provider: string;
      branch: string;
      ticksRemaining: number;
      willRateLimit: boolean;
    }
  >();
  const verifyCountByIssue = new Map<string, number>();
  const integrateCountByIssue = new Map<string, number>();

  const observeActiveCaps = () => {
    const stats = activeRunStats(db, "team");
    assert.equal(stats.duplicateIssues.length, 0, "Zero duplicate active runs for same issue");
    assert.ok(stats.total <= 12, `Workspace concurrency ${stats.total} exceeded 12`);
    if (stats.total > peakWorkspaceActive) peakWorkspaceActive = stats.total;
    for (const [proj, count] of stats.byProject) {
      assert.ok(count <= 6, `Project ${proj} concurrency ${count} exceeded 6`);
      peakProjectActive.set(proj, Math.max(peakProjectActive.get(proj) ?? 0, count));
    }
  };

  const engine = new FactoryEngine(db, {
    now: () => clock,
    readUsageLimits: async (): Promise<{ spendTodayUsd: number; limits: UsageLimit[] }> => ({
      spendTodayUsd: 4.25,
      limits: [
        {
          provider: "codex",
          pool: "primary",
          minutes: 300,
          usedPercent: 45,
          resetsAt: new Date(clock + 30 * 60_000).toISOString(),
          observedAt: new Date(clock).toISOString(),
        },
      ],
    }),
    launchImplement: async (_tracker, run, selection) => {
      observeActiveCaps();
      const idNum = ++seq;
      const threadId = `soak-thr-${idNum}`;
      const branch = `kestrel/${run.issueKey.toLowerCase()}-${String(idNum).padStart(8, "0")}`;
      const provider = selection.split("/")[0];
      // Deterministically inject transient rate limits (~7% of codex launches).
      const willRateLimit = provider === "codex" && idNum % 14 === 0;
      liveThreads.set(threadId, {
        issueKey: run.issueKey,
        stage: "implement",
        provider,
        branch,
        ticksRemaining: idNum % 2,
        willRateLimit,
      });
      return { threadId, branch, worktreePath: `/tmp/soak/${run.issueKey}`, link: null };
    },
    deconflictPr: async (_tracker, run) => {
      observeActiveCaps();
      deconflictEvents++;
      const idNum = ++seq;
      const threadId = `soak-deconflict-${idNum}`;
      const branch = run.branch ?? `kestrel/${run.issueKey.toLowerCase()}-deconf01`;
      liveThreads.set(threadId, {
        issueKey: run.issueKey,
        stage: "deconflict",
        provider: run.provider ?? "codex",
        branch,
        ticksRemaining: 0,
        willRateLimit: false,
      });
      return { threadId, branch };
    },
    pollThreads: async (threadIds) => {
      const threads = new Map<string, BulkThreadSnapshot>();
      for (const id of threadIds) {
        const entry = liveThreads.get(id);
        if (!entry) continue;
        if (entry.ticksRemaining > 0) {
          entry.ticksRemaining--;
          threads.set(id, {
            threadId: id,
            status: "running",
            branch: entry.branch,
            pendingRequestCount: 0,
            updatedAt: new Date(clock).toISOString(),
            error: null,
          });
          continue;
        }
        liveThreads.delete(id);
        if (entry.willRateLimit) {
          rateLimitEvents++;
          threads.set(id, {
            threadId: id,
            status: "Rate limited",
            branch: entry.branch,
            pendingRequestCount: 0,
            updatedAt: new Date(clock).toISOString(),
            error: "429 rate limit exceeded",
          });
        } else {
          threads.set(id, {
            threadId: id,
            status: "completed",
            branch: entry.branch,
            pendingRequestCount: 0,
            updatedAt: new Date(clock).toISOString(),
            error: null,
          });
        }
      }
      return { source: "sqlite", threads };
    },
    runVerify: async ({ cwd }) => {
      observeActiveCaps();
      const key = cwd.split("/").at(-1) ?? "";
      const num = Number(key.split("-")[1] ?? "0");
      const count = (verifyCountByIssue.get(key) ?? 0) + 1;
      verifyCountByIssue.set(key, count);
      // Deterministically fail first verify on ~10% of issues to exercise retry loop.
      if (count === 1 && num % 10 === 0) {
        verifyRetryEvents++;
        return failVerify(`Transient verify failure on ${key}`);
      }
      return okVerify();
    },
    integratePr: async (trk, run: FactoryRun) => {
      observeActiveCaps();
      const project = trk.get(run.issueKey).project;
      const cur = (activeIntegrateByProject.get(project) ?? 0) + 1;
      activeIntegrateByProject.set(project, cur);
      peakIntegrateByProject.set(project, Math.max(peakIntegrateByProject.get(project) ?? 0, cur));
      assert.equal(cur, 1, `Concurrent integrate detected in ${project}`);

      const count = (integrateCountByIssue.get(run.issueKey) ?? 0) + 1;
      integrateCountByIssue.set(run.issueKey, count);
      const num = Number(run.issueKey.split("-")[1] ?? "0");

      try {
        // Deterministically exercise waiting and dirty -> deconflict paths.
        if (count === 1 && num % 25 === 0) {
          return { status: "waiting", message: "Waiting for checks" };
        }
        if (count === 1 && num % 33 === 0) {
          return { status: "dirty", message: "Merge conflict with main" };
        }
        return { status: "merged", message: `Merged ${run.issueKey}` };
      } finally {
        activeIntegrateByProject.set(project, (activeIntegrateByProject.get(project) ?? 1) - 1);
      }
    },
  });

  let ticks = 0;
  const maxTicks = 400;
  while (ticks < maxTicks) {
    ticks++;
    clock += 10_000;
    const stats = await engine.tick();
    assert.deepEqual(stats.errors, []);
    observeActiveCaps();
    const done = tracker.issues().filter((i) => i.status === "Done").length;
    if (done === 200) break;
  }

  assert.equal(tracker.issues().filter((i) => i.status === "Done").length, 200);
  const remainingActive = db
    .prepare(
      "SELECT count(*) AS cnt FROM factory_runs WHERE status IN ('queued','leased','running','retry_wait')",
    )
    .get();
  const stuckLeases = db
    .prepare("SELECT count(*) AS cnt FROM factory_runs WHERE status='leased' OR leaseUntil>0")
    .get();

  assert.equal(Number(remainingActive?.cnt ?? -1), 0, "Zero remaining active runs");
  assert.equal(Number(stuckLeases?.cnt ?? -1), 0, "Zero stuck leases");
  assert.ok(
    peakWorkspaceActive <= 12 && peakWorkspaceActive >= 6,
    `peakWorkspace=${peakWorkspaceActive}`,
  );
  for (const proj of projects) {
    assert.ok((peakProjectActive.get(proj) ?? 0) <= 6, `peak ${proj} <= 6`);
    assert.equal(peakIntegrateByProject.get(proj), 1, `integrate ${proj} serialized at 1`);
  }
  assert.ok(rateLimitEvents > 0, "Soak test exercised rate-limit failover");
  assert.ok(verifyRetryEvents > 0, "Soak test exercised verify retries");
  assert.ok(deconflictEvents > 0, "Soak test exercised dirty -> deconflict flow");
});
