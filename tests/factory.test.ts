import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { FactoryEngine, type FactoryEngineDeps } from "../src/server/factory";
import type { Snapshot } from "../src/server/review-git";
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
    syncStages: true,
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
    syncStages: true,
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
    syncStages: true,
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
  const queuedVerifyRuns = tracker.enqueueFactoryRuns({
    keys: [...kesIssues.map((i) => i.key), ...webIssues.map((i) => i.key)],
    stage: "verify",
  });
  for (const r of queuedVerifyRuns) {
    tracker.updateFactoryRun(r.id, { worktreePath: `/tmp/wt/${r.issueKey}` });
  }

  const inFlightByProject = new Map<string, number>();
  const peakByProject = new Map<string, number>();
  let totalInFlight = 0;
  let peakTotalInFlight = 0;

  const engine = new FactoryEngine(db, {
    syncStages: true,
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
  const [waitVerify] = tracker.enqueueFactoryRuns({ keys: [waitIssue.key], stage: "verify" });
  tracker.updateFactoryRun(waitVerify.id, {
    status: "passed",
    worktreePath: `/tmp/wt/${waitIssue.key}`,
    finishedAt: new Date().toISOString(),
  });
  const [waitRun] = tracker.enqueueFactoryRuns({ keys: [waitIssue.key], stage: "integrate" });
  tracker.updateFactoryRun(waitRun.id, { worktreePath: `/tmp/wt/${waitIssue.key}` });
  tracker.enqueueFactoryRuns({ keys: [dirtyIssue.key], stage: "integrate" });

  // Place dirtyIssue in WEB so both integrate on the same tick.
  const webDirty = create("Web dirty", { project: "WEB" });
  tracker.cancelActiveRuns(dirtyIssue.key);
  const [webVerify] = tracker.enqueueFactoryRuns({ keys: [webDirty.key], stage: "verify" });
  tracker.updateFactoryRun(webVerify.id, {
    status: "passed",
    worktreePath: `/tmp/wt/${webDirty.key}`,
    finishedAt: new Date().toISOString(),
  });
  const [webIntegrate] = tracker.enqueueFactoryRuns({ keys: [webDirty.key], stage: "integrate" });
  tracker.updateFactoryRun(webIntegrate.id, { worktreePath: `/tmp/wt/${webDirty.key}` });

  let clock = Date.now();
  let waitAttempts = 0;
  let dirtyAttempts = 0;
  let deconflictCalls = 0;
  let verifyCalls = 0;
  const deconflictThreads = new Map<string, string>();

  const engine = new FactoryEngine(db, {
    syncStages: true,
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
    syncStages: true,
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
    syncStages: true,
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
  const [verifyRun] = tracker.enqueueFactoryRuns({ keys: [verifyIssue.key], stage: "verify" });
  tracker.updateFactoryRun(verifyRun.id, { worktreePath: `/tmp/wt/${verifyIssue.key}` });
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
    syncStages: true,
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
    syncStages: true,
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
    syncStages: true,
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

test("autonomy and pre-merge gates block supervised, unverified, and unreviewed integration", async (t) => {
  const { db, tracker, create } = setupDb(t);

  // 1. Supervised mode escalates direct integrate & promote_merge to needs_human (never merges).
  tracker.saveFactory({
    project: "KES",
    mode: "running",
    autonomy: "supervised",
    maxConcurrency: 4,
    providerPool: ["codex/gpt-6.3-astra"],
    verifyCommand: "",
  });

  const supervisedIssue = create("Supervised issue", { project: "KES" });
  tracker.enqueueFactoryRuns({ keys: [supervisedIssue.key], stage: "integrate" });

  let integrateCalls = 0;
  const engine = new FactoryEngine(db, {
    syncStages: true,
    integratePr: async () => {
      integrateCalls++;
      return { status: "merged", message: "Merged" };
    },
  });

  await engine.tick();
  assert.equal(integrateCalls, 0);
  assert.equal(tracker.get(supervisedIssue.key).status, "In review");
  assert.equal(tracker.latestFactoryRun(supervisedIssue.key)?.status, "needs_human");
  assert.match(
    tracker.latestFactoryRun(supervisedIssue.key)?.error ?? "",
    /Supervised mode requires human review/,
  );

  // Even defaultIntegratePr refuses supervised mode without calling Reviews.
  const defaultEngine = new FactoryEngine(db, { syncStages: true });
  const supervisedDirect = create("Supervised default integrate", { project: "KES" });
  tracker.enqueueFactoryRuns({ keys: [supervisedDirect.key], stage: "integrate" });
  await defaultEngine.tick();
  assert.equal(tracker.get(supervisedDirect.key).status, "In review");
  assert.equal(tracker.latestFactoryRun(supervisedDirect.key)?.status, "needs_human");

  // auto_pr never merges a Waiting PR via defaultIntegratePr; it pauses merge and awaits human merge.
  tracker.saveFactory({
    project: "KES",
    mode: "running",
    autonomy: "auto_pr",
    maxConcurrency: 4,
    providerPool: ["codex/gpt-6.3-astra"],
    verifyCommand: "",
  });
  const autoPrWaiting = create("Auto PR waiting", {
    project: "KES",
    status: "In review",
    assignee: "AI",
  });
  db.prepare(
    "INSERT INTO pull_requests(key,repo,branch,sha,number,status,message,lease) VALUES(?,'acme/repo','kestrel/kes-50-12345678',?,50,'Waiting','Waiting for checks',0)",
  ).run(autoPrWaiting.key, "d".repeat(40));
  tracker.enqueueFactoryRuns({ keys: [autoPrWaiting.key], stage: "integrate" });
  await defaultEngine.tick();
  assert.equal(tracker.get(autoPrWaiting.key).status, "In review");
  assert.equal(tracker.get(autoPrWaiting.key).prStatus, "Needs attention");
  assert.equal(tracker.latestFactoryRun(autoPrWaiting.key)?.status, "needs_human");
  assert.match(tracker.latestFactoryRun(autoPrWaiting.key)?.error ?? "", /awaiting human merge/i);

  // 2. Unverified integration routes back to queued verify when verifyCommand is configured.
  tracker.saveFactory({
    project: "WEB",
    mode: "running",
    autonomy: "auto_merge",
    maxConcurrency: 4,
    providerPool: ["codex/gpt-6.3-astra"],
    verifyCommand: "npm test",
  });
  const unverified = create("Unverified issue", { project: "WEB" });
  const [unverifiedIntegrate] = tracker.enqueueFactoryRuns({
    keys: [unverified.key],
    stage: "integrate",
  });
  tracker.updateFactoryRun(unverifiedIntegrate.id, { worktreePath: `/tmp/wt/${unverified.key}` });

  let verifyCalls = 0;
  const verifyEngine = new FactoryEngine(db, {
    syncStages: true,
    runVerify: async () => {
      verifyCalls++;
      return okVerify("green");
    },
    integratePr: async () => {
      integrateCalls++;
      return { status: "merged", message: "Merged after verify" };
    },
  });

  // Tick 1: executeIntegrateRuns blocks unverified integrate and routes to queued verify.
  await verifyEngine.tick();
  assert.equal(integrateCalls, 0);
  assert.equal(verifyCalls, 0);
  assert.equal(tracker.latestFactoryRun(unverified.key)?.stage, "verify");
  assert.equal(tracker.latestFactoryRun(unverified.key)?.status, "queued");

  // Tick 2: verify runs & passes -> integrate runs & merges!
  await verifyEngine.tick();
  assert.equal(verifyCalls, 1);
  assert.equal(integrateCalls, 1);
  assert.equal(tracker.get(unverified.key).status, "Done");

  // 3. Unreviewed integration routes back to queued review when reviewModel is configured.
  tracker.saveFactory({
    project: "INF",
    mode: "running",
    autonomy: "auto_merge",
    maxConcurrency: 4,
    providerPool: ["codex/gpt-6.3-astra", "claudeAgent/claude-opus-5-6"],
    verifyCommand: "",
    reviewModel: "claudeAgent/claude-opus-5-6",
  });
  const unreviewed = create("Unreviewed issue", { project: "INF" });
  tracker.enqueueFactoryRuns({ keys: [unreviewed.key], stage: "integrate" });

  let reviewCalls = 0;
  let infIntegrateCalls = 0;
  const reviewEngine = new FactoryEngine(db, {
    syncStages: true,
    launchReview: async () => {
      reviewCalls++;
      return { ok: true, summary: "Reviewed cleanly" };
    },
    integratePr: async () => {
      infIntegrateCalls++;
      return { status: "merged", message: "Merged after review" };
    },
  });

  // Tick 1: blocks unreviewed integrate and queues review.
  await reviewEngine.tick();
  assert.equal(infIntegrateCalls, 0);
  assert.equal(reviewCalls, 0);
  assert.equal(tracker.latestFactoryRun(unreviewed.key)?.stage, "review");
  assert.equal(tracker.latestFactoryRun(unreviewed.key)?.status, "queued");

  // Tick 2: review passes -> integrate merges!
  await reviewEngine.tick();
  assert.equal(reviewCalls, 1);
  assert.equal(infIntegrateCalls, 1);
  assert.equal(tracker.get(unreviewed.key).status, "Done");
});

test("post-deconflict routes through reviewModel and supervised gates instead of bypassing to integrate", async (t) => {
  const { db, tracker, create } = setupDb(t);

  // KES: auto_merge + reviewModel (no verifyCommand) -> deconflict must route through review!
  tracker.saveFactory({
    project: "KES",
    mode: "running",
    autonomy: "auto_merge",
    maxConcurrency: 4,
    providerPool: ["codex/gpt-6.3-astra", "claudeAgent/claude-opus-5-6"],
    verifyCommand: "",
    reviewModel: "claudeAgent/claude-opus-5-6",
  });
  // WEB: supervised (no verifyCommand, no reviewModel) -> deconflict must stop in In review!
  tracker.saveFactory({
    project: "WEB",
    mode: "running",
    autonomy: "supervised",
    maxConcurrency: 4,
    providerPool: ["codex/gpt-6.3-astra"],
    verifyCommand: "",
  });

  const reviewDeconflict = create("Deconflict needs review", { project: "KES" });
  const supervisedDeconflict = create("Deconflict needs human", { project: "WEB" });
  tracker.enqueueFactoryRuns({ keys: [reviewDeconflict.key], stage: "deconflict" });
  tracker.enqueueFactoryRuns({ keys: [supervisedDeconflict.key], stage: "deconflict" });

  let seq = 0;
  let reviewCalls = 0;
  const integratedKeys: string[] = [];
  const threads = new Map<string, string>();

  const engine = new FactoryEngine(db, {
    syncStages: true,
    deconflictPr: async (_tracker, run) => {
      const threadId = `dec-${++seq}`;
      const branch = `kestrel/${run.issueKey.toLowerCase()}-12345678`;
      threads.set(threadId, branch);
      return { threadId, branch };
    },
    pollThreads: async (ids) => {
      const map = new Map<string, BulkThreadSnapshot>();
      for (const id of ids) {
        const branch = threads.get(id);
        if (!branch) continue;
        map.set(id, {
          threadId: id,
          status: "completed",
          branch,
          pendingRequestCount: 0,
          updatedAt: new Date().toISOString(),
          error: null,
        });
      }
      return { source: "sqlite", threads: map };
    },
    launchReview: async () => {
      reviewCalls++;
      return { ok: true, summary: "Post-deconflict review ok" };
    },
    integratePr: async (_tracker, run) => {
      integratedKeys.push(run.issueKey);
      return { status: "merged", message: "Merged" };
    },
  });

  // Tick 1: dispatches both deconflict runs.
  await engine.tick();
  // Tick 2: both deconflicts complete -> KES runs review then integrates; WEB stops in In review!
  await engine.tick();

  assert.equal(reviewCalls, 1, "post-deconflict must run reviewModel when configured");
  assert.deepEqual(integratedKeys, [reviewDeconflict.key]);
  assert.equal(tracker.get(reviewDeconflict.key).status, "Done");
  assert.equal(tracker.get(supervisedDeconflict.key).status, "In review");
  assert.equal(tracker.latestFactoryRun(supervisedDeconflict.key)?.stage, "deconflict");
  assert.equal(tracker.latestFactoryRun(supervisedDeconflict.key)?.status, "passed");
});

test("releaseResolvingGroup clears pull_requests.resolvingKey and returns peer issues to In review on deconflict completion, failure, and cancel", async (t) => {
  const { db, tracker, create } = setupDb(t);
  tracker.saveFactory({
    project: null,
    mode: "running",
    autonomy: "supervised",
    maxConcurrency: 4,
    providerPool: ["codex/gpt-6.3-astra"],
    verifyCommand: "",
    maxAttempts: 1,
  });

  const seedGroup = (label: string, threadId: string) => {
    const leader = create(`${label} leader`, { status: "In progress", assignee: "AI" });
    const peer = create(`${label} peer`, { status: "In progress", assignee: "AI" });
    const sha = "a".repeat(40);
    db.prepare(
      "INSERT INTO pull_requests(key,repo,branch,sha,number,status,message,resolvingKey) VALUES(?,'acme/repo',?,?,10,'Resolving','Resolving...',?)",
    ).run(leader.key, `kestrel/${leader.key.toLowerCase()}-11111111`, sha, leader.key);
    db.prepare(
      "INSERT INTO pull_requests(key,repo,branch,sha,number,status,message,resolvingKey) VALUES(?,'acme/repo',?,?,11,'Resolving','Resolving...',?)",
    ).run(peer.key, `kestrel/${peer.key.toLowerCase()}-22222222`, sha, leader.key);
    const [run] = tracker.enqueueFactoryRuns({ keys: [leader.key], stage: "deconflict" });
    tracker.updateFactoryRun(run.id, {
      status: "running",
      threadId,
      branch: `kestrel/${leader.key.toLowerCase()}-11111111`,
    });
    return { leader, peer };
  };

  const passGroup = seedGroup("Pass", "thr-dec-pass");
  const failGroup = seedGroup("Fail", "thr-dec-fail");
  const cancelGroup = seedGroup("Cancel", "thr-dec-cancel");

  const threadStates = new Map<string, BulkThreadSnapshot>([
    [
      "thr-dec-pass",
      {
        threadId: "thr-dec-pass",
        status: "completed",
        branch: `kestrel/${passGroup.leader.key.toLowerCase()}-11111111`,
        pendingRequestCount: 0,
        updatedAt: new Date().toISOString(),
        error: null,
      },
    ],
    [
      "thr-dec-fail",
      {
        threadId: "thr-dec-fail",
        status: "Failed",
        branch: `kestrel/${failGroup.leader.key.toLowerCase()}-11111111`,
        pendingRequestCount: 0,
        updatedAt: new Date().toISOString(),
        error: "Conflict resolution failed",
      },
    ],
    [
      "thr-dec-cancel",
      {
        threadId: "thr-dec-cancel",
        status: "running",
        branch: `kestrel/${cancelGroup.leader.key.toLowerCase()}-11111111`,
        pendingRequestCount: 0,
        updatedAt: new Date().toISOString(),
        error: null,
      },
    ],
  ]);

  const engine = new FactoryEngine(db, {
    syncStages: true,
    pollThreads: async (ids) => ({
      source: "sqlite",
      threads: new Map(
        ids.flatMap((id) => {
          const snap = threadStates.get(id);
          return snap ? [[id, snap] as const] : [];
        }),
      ),
    }),
  });

  await engine.tick();

  // Pass group: both PRs cleared, peer moved back to In review.
  assert.equal(tracker.get(passGroup.leader.key).prStatus, "Needs attention");
  assert.equal(tracker.get(passGroup.leader.key).resolvingKey, null);
  assert.equal(tracker.get(passGroup.peer.key).prStatus, "Needs attention");
  assert.equal(tracker.get(passGroup.peer.key).resolvingKey, null);
  assert.equal(tracker.get(passGroup.peer.key).status, "In review");

  // Fail group: both PRs cleared, peer and leader moved back to In review.
  assert.equal(tracker.get(failGroup.leader.key).prStatus, "Needs attention");
  assert.equal(tracker.get(failGroup.leader.key).resolvingKey, null);
  assert.equal(tracker.get(failGroup.peer.key).prStatus, "Needs attention");
  assert.equal(tracker.get(failGroup.peer.key).resolvingKey, null);
  assert.equal(tracker.get(failGroup.peer.key).status, "In review");

  // Cancel group: still resolving until canceled via performAction.
  assert.equal(tracker.get(cancelGroup.leader.key).resolvingKey, cancelGroup.leader.key);
  await engine.performAction(tracker, { action: "cancel", key: cancelGroup.leader.key });
  assert.equal(tracker.get(cancelGroup.leader.key).prStatus, "Needs attention");
  assert.equal(tracker.get(cancelGroup.leader.key).resolvingKey, null);
  assert.equal(tracker.get(cancelGroup.peer.key).prStatus, "Needs attention");
  assert.equal(tracker.get(cancelGroup.peer.key).resolvingKey, null);
  assert.equal(tracker.get(cancelGroup.peer.key).status, "In review");
});

test("non-blocking tick launches slow verify in background without blocking concurrent tick, performAction, or shutdown", async (t) => {
  const { db, tracker, create } = setupDb(t);
  tracker.saveFactory({
    project: null,
    mode: "running",
    autonomy: "auto_merge",
    maxConcurrency: 4,
    providerPool: ["codex/gpt-6.3-astra"],
    verifyCommand: "npm test",
  });

  const slowVerifyIssue = create("Slow verify");
  const fastIssue = create("Fast sibling");
  const cancelableIssue = create("Cancelable sibling");

  const [slowRun] = tracker.enqueueFactoryRuns({ keys: [slowVerifyIssue.key], stage: "verify" });
  tracker.updateFactoryRun(slowRun.id, { worktreePath: `/tmp/wt/${slowVerifyIssue.key}` });
  tracker.enqueueFactoryRuns({ keys: [cancelableIssue.key], stage: "implement" });

  let verifyStartedResolve: (() => void) | null = null;
  const verifyStarted = new Promise<void>((resolve) => {
    verifyStartedResolve = resolve;
  });
  let verifyAborted = false;
  const launched: string[] = [];
  const changes: Array<Workspace | "all"> = [];

  // Default syncStages (false): tick() must NOT await slow verify!
  const engine = new FactoryEngine(db, {
    launchImplement: async (_tracker, run) => {
      launched.push(run.issueKey);
      return {
        threadId: `nb-thr-${launched.length}`,
        branch: `kestrel/${run.issueKey.toLowerCase()}-12345678`,
        worktreePath: `/tmp/wt/${run.issueKey}`,
        link: null,
      };
    },
    runVerify: async ({ signal }) => {
      verifyStartedResolve?.();
      return await new Promise<VerifyResult>((resolve) => {
        signal?.addEventListener(
          "abort",
          () => {
            verifyAborted = true;
            resolve({
              ok: false,
              exitCode: null,
              timedOut: false,
              aborted: true,
              durationMs: 2,
              outputTail: "",
            });
          },
          { once: true },
        );
      });
    },
    onChange: (ws) => changes.push(ws),
  });

  // Tick 1 returns immediately while slow verify stays running in backgroundTasks!
  await engine.tick();
  await verifyStarted;
  assert.equal(tracker.latestFactoryRun(slowVerifyIssue.key)?.status, "leased");

  // While slow verify is still blocked, concurrent performAction and tick() complete immediately!
  await engine.performAction(tracker, { action: "cancel", key: cancelableIssue.key });
  assert.equal(tracker.latestFactoryRun(cancelableIssue.key)?.status, "canceled");

  tracker.enqueueFactoryRuns({ keys: [fastIssue.key], stage: "implement" });
  await engine.tick();
  assert.ok(launched.includes(fastIssue.key), "concurrent tick must dispatch while slow verify runs");

  // shutdown() aborts the background verify and waitForIdle() settles cleanly.
  const changesBeforeShutdown = changes.length;
  engine.shutdown();
  await engine.waitForIdle();
  assert.equal(verifyAborted, true);
  assert.equal(tracker.latestFactoryRun(slowVerifyIssue.key)?.status, "canceled");
  assert.ok(changes.length > changesBeforeShutdown, "background task completion invokes onChange");
});

test("executeVerifyRuns never runs in project.path main checkout and resolves isolated linked worktrees", async (t) => {
  const { db, tracker, create } = setupDb(t);
  const rootDir = mkdtempSync(join(tmpdir(), "kestrel-wt-test-"));
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));

  const repoDir = join(rootDir, "main-repo");
  execFileSync("git", ["init", "-b", "main", repoDir], { stdio: "ignore" });
  execFileSync("git", ["-C", repoDir, "config", "user.email", "test@example.com"]);
  execFileSync("git", ["-C", repoDir, "config", "user.name", "Test"]);
  writeFileSync(join(repoDir, "README.md"), "hello\n");
  execFileSync("git", ["-C", repoDir, "add", "README.md"]);
  execFileSync("git", ["-C", repoDir, "commit", "-m", "init"], { stdio: "ignore" });

  db.prepare("UPDATE projects SET path=? WHERE key='KES'").run(repoDir);
  tracker.saveFactory({
    project: "KES",
    mode: "running",
    autonomy: "supervised",
    maxConcurrency: 4,
    providerPool: ["codex/gpt-6.3-astra"],
    verifyCommand: "npm test",
  });

  const missingWt = create("Missing worktree", { project: "KES" });
  const mainCheckoutWt = create("Main checkout worktree", { project: "KES" });
  const linkedWtIssue = create("Linked worktree via git ref", { project: "KES" });

  const branch = `kestrel/${linkedWtIssue.key.toLowerCase()}-abcdef12`;
  const linkedWtDir = join(rootDir, "wt-linked");
  execFileSync("git", ["-C", repoDir, "worktree", "add", "-b", branch, linkedWtDir, "main"], {
    stdio: "ignore",
  });

  tracker.enqueueFactoryRuns({ keys: [missingWt.key], stage: "verify" });
  const [mainRun] = tracker.enqueueFactoryRuns({ keys: [mainCheckoutWt.key], stage: "verify" });
  tracker.updateFactoryRun(mainRun.id, { worktreePath: repoDir });
  const [linkedRun] = tracker.enqueueFactoryRuns({ keys: [linkedWtIssue.key], stage: "verify" });
  tracker.updateFactoryRun(linkedRun.id, { branch, worktreePath: null });

  const verifiedCwds: string[] = [];
  const engine = new FactoryEngine(db, {
    syncStages: true,
    runVerify: async ({ cwd }) => {
      verifiedCwds.push(cwd);
      return okVerify("isolated ok");
    },
  });

  await engine.tick();

  // Missing worktree and main checkout must escalate without running verifyCommand.
  assert.equal(tracker.latestFactoryRun(missingWt.key)?.status, "needs_human");
  assert.match(
    tracker.latestFactoryRun(missingWt.key)?.error ?? "",
    /No isolated worktree found for verification/,
  );
  assert.equal(tracker.get(missingWt.key).status, "In review");

  assert.equal(tracker.latestFactoryRun(mainCheckoutWt.key)?.status, "needs_human");
  assert.match(
    tracker.latestFactoryRun(mainCheckoutWt.key)?.error ?? "",
    /No isolated worktree found for verification/,
  );

  // Linked worktree discovered from git for-each-ref succeeds and never uses main checkout.
  assert.equal(verifiedCwds.length, 1);
  assert.equal(realpathSync(verifiedCwds[0]), realpathSync(linkedWtDir));
  assert.equal(tracker.latestFactoryRun(linkedWtIssue.key)?.status, "passed");
});

test("defaultLaunchImplement preserves Starting/Waiting for input sessions and sessions bound to open PRs", async (t) => {
  const { db, tracker, create } = setupDb(t);
  tracker.saveFactory({
    project: "KES",
    mode: "running",
    autonomy: "supervised",
    maxConcurrency: 4,
    providerPool: ["codex/gpt-6.3-astra"],
    verifyCommand: "",
    maxAttempts: 1,
  });

  const nowIso = new Date().toISOString();
  const startingIssue = create("Starting session");
  const waitingInputIssue = create("Waiting for input session");
  const waitingPrIssue = create("Waiting PR session");
  const publishingPrIssue = create("Publishing PR session");

  db.prepare(
    "INSERT INTO resolution_sessions(key,thread,status,branch,started,model) VALUES(?,'thr-s','Starting','kestrel/kes-1-11111111',?,'codex/gpt-6.3-astra')",
  ).run(startingIssue.key, nowIso);
  db.prepare(
    "INSERT INTO resolution_sessions(key,thread,status,branch,started,model) VALUES(?,'thr-w','Waiting for input','kestrel/kes-2-22222222',?,'codex/gpt-6.3-astra')",
  ).run(waitingInputIssue.key, nowIso);
  db.prepare(
    "INSERT INTO resolution_sessions(key,thread,status,branch,started,model) VALUES(?,'thr-p1','completed','kestrel/kes-3-33333333',?,'codex/gpt-6.3-astra')",
  ).run(waitingPrIssue.key, nowIso);
  db.prepare(
    "INSERT INTO pull_requests(key,repo,branch,sha,number,status,message) VALUES(?,'acme/repo','kestrel/kes-3-33333333',?,3,'Waiting','Waiting for checks')",
  ).run(waitingPrIssue.key, "b".repeat(40));
  db.prepare(
    "INSERT INTO resolution_sessions(key,thread,status,branch,started,model) VALUES(?,'thr-p2','completed','kestrel/kes-4-44444444',?,'codex/gpt-6.3-astra')",
  ).run(publishingPrIssue.key, nowIso);
  db.prepare(
    "INSERT INTO pull_requests(key,repo,branch,sha,number,status,message) VALUES(?,'acme/repo','kestrel/kes-4-44444444',?,4,'Publishing','Publishing PR')",
  ).run(publishingPrIssue.key, "c".repeat(40));

  tracker.enqueueFactoryRuns({
    keys: [startingIssue.key, waitingInputIssue.key, waitingPrIssue.key, publishingPrIssue.key],
  });

  // Uses real defaultLaunchImplement (no override).
  const engine = new FactoryEngine(db, { syncStages: true });
  await engine.tick();

  // None of the protected sessions may be wiped!
  for (const key of [
    startingIssue.key,
    waitingInputIssue.key,
    waitingPrIssue.key,
    publishingPrIssue.key,
  ]) {
    const row = db.prepare("SELECT status FROM resolution_sessions WHERE key=?").get(key);
    assert.ok(row, `resolution_sessions row for ${key} must not be deleted`);
    assert.equal(tracker.latestFactoryRun(key)?.status, "needs_human");
  }
});

test("collectStageCandidates skips issues reassigned away from AI", async (t) => {
  const { db, tracker, create } = setupDb(t);
  tracker.saveFactory({
    project: "KES",
    mode: "running",
    autonomy: "supervised",
    maxConcurrency: 4,
    providerPool: ["codex/gpt-6.3-astra"],
    verifyCommand: "",
  });

  const reassignedToMe = create("Reassigned to Me");
  const unassigned = create("Unassigned later");
  const stillAi = create("Still AI");
  tracker.enqueueFactoryRuns({ keys: [reassignedToMe.key, unassigned.key, stillAi.key] });

  const meFresh = tracker.get(reassignedToMe.key);
  tracker.update({ key: meFresh.key, version: meFresh.version, changes: { assignee: "Me" } });
  // Simulate a stale queued run where assignee changed directly in SQLite so collectStageCandidates is exercised too.
  db.prepare("UPDATE issues SET assignee='Unassigned' WHERE key=?").run(unassigned.key);

  const launched: string[] = [];
  const engine = new FactoryEngine(db, {
    syncStages: true,
    launchImplement: async (_tracker, run) => {
      launched.push(run.issueKey);
      return {
        threadId: `ai-thr-${launched.length}`,
        branch: `kestrel/${run.issueKey.toLowerCase()}-12345678`,
        worktreePath: null,
        link: null,
      };
    },
  });

  await engine.tick();
  assert.deepEqual(launched, [stillAi.key]);
  assert.equal(tracker.latestFactoryRun(reassignedToMe.key)?.status, "canceled");
  assert.equal(tracker.latestFactoryRun(unassigned.key)?.status, "queued");
});

test("collectStageCandidates marks merged integrate runs passed and stopAll isolates busy targets", async (t) => {
  const { db, tracker, create } = setupDb(t);
  tracker.saveFactory({
    project: "KES",
    mode: "running",
    autonomy: "auto_merge",
    maxConcurrency: 4,
    providerPool: ["codex/gpt-6.3-astra"],
    verifyCommand: "",
    maxAttempts: 2,
  });

  const mergedIssue = create("Already merged by pollReviews", { assignee: "AI" });
  const [integrateRun] = tracker.enqueueFactoryRuns({
    keys: [mergedIssue.key],
    stage: "integrate",
  });
  assert.equal(integrateRun.stage, "integrate");
  db.prepare("UPDATE issues SET status='Done' WHERE key=?").run(mergedIssue.key);
  db.prepare(
    `INSERT INTO pull_requests(key,repo,branch,sha,number,status,message,lease)
     VALUES(?,'org/repo','kestrel/kes-1-12345678','aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',12,'Merged','PR #12 merged into main.',0)`,
  ).run(mergedIssue.key);

  const busyPrIssue = create("Busy PR lease", { assignee: "AI", status: "In review" });
  db.prepare(
    `INSERT INTO pull_requests(key,repo,branch,sha,number,status,message,lease)
     VALUES(?,'org/repo','kestrel/kes-2-12345678','bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',13,'Waiting','Waiting for checks.',?)`,
  ).run(busyPrIssue.key, Date.now() + 60_000);

  const activeSessionIssue = create("Active session to interrupt", {
    assignee: "AI",
    status: "In progress",
  });
  db.prepare(
    `INSERT INTO resolution_sessions(key,thread,link,status,branch,started,model)
     VALUES(?,'thr-active-stop',NULL,'running','kestrel/kes-3-12345678',?,'codex/gpt-6.3-astra')`,
  ).run(activeSessionIssue.key, new Date().toISOString());

  const stoppedTargets: string[] = [];
  const engine = new FactoryEngine(db, {
    syncStages: true,
    stopSessions: async (_tracker, targets) => {
      for (const item of targets) stoppedTargets.push(item.key);
      return { failures: [] };
    },
  });

  await engine.tick();
  const afterTick = tracker.latestFactoryRun(mergedIssue.key);
  assert.equal(afterTick?.status, "passed");
  assert.match(afterTick?.summary ?? "", /PR #12 merged/);

  const stopRes = await engine.stopAll(tracker, "KES");
  assert.deepEqual(stoppedTargets, [activeSessionIssue.key]);
  assert.equal(stopRes.failures.length, 1);
  assert.equal(stopRes.failures[0].key, busyPrIssue.key);
});

test("reconcileRunningT3Runs reclaims missing threads after 2-minute grace window and deleted threads immediately", async (t) => {
  const { db, tracker, create } = setupDb(t);
  tracker.saveFactory({
    project: "KES",
    mode: "running",
    autonomy: "supervised",
    maxConcurrency: 2,
    providerPool: ["codex/gpt-6.3-astra"],
    verifyCommand: "",
    maxAttempts: 2,
  });

  let clock = Date.parse("2027-01-01T00:00:00.000Z");
  const retryMissing = create("Missing retries");
  const escalateMissing = create("Missing escalates");
  const queuedBehind = create("Queued behind leaked slots");
  const deletedImmediate = create("Explicitly deleted thread");

  const [r1, r2] = tracker.enqueueFactoryRuns({ keys: [retryMissing.key, escalateMissing.key] });
  tracker.updateFactoryRun(r1.id, {
    status: "running",
    threadId: "thr-missing-1",
    startedAt: new Date(clock).toISOString(),
    attempt: 1,
    maxAttempts: 2,
  });
  tracker.updateFactoryRun(r2.id, {
    status: "running",
    threadId: "thr-missing-2",
    startedAt: new Date(clock).toISOString(),
    attempt: 2,
    maxAttempts: 2,
  });
  tracker.enqueueFactoryRuns({ keys: [queuedBehind.key] });

  const launched: string[] = [];
  const deletedIds = new Set<string>();
  const engine = new FactoryEngine(db, {
    syncStages: true,
    now: () => clock,
    pollThreads: async () =>
      ({
        source: "sqlite",
        threads: new Map(),
        deletedThreadIds: new Set(deletedIds),
      }) as BulkThreadPollResult,
    launchImplement: async (_tracker, run) => {
      launched.push(run.issueKey);
      return {
        threadId: `reclaimed-${launched.length}`,
        branch: `kestrel/${run.issueKey.toLowerCase()}-12345678`,
        worktreePath: null,
        link: null,
      };
    },
  });

  // Before 2-minute grace window: missing threads stay running, queuedBehind stays blocked by WIP=2.
  clock += 60_000;
  await engine.tick();
  assert.equal(tracker.latestFactoryRun(retryMissing.key)?.status, "running");
  assert.equal(tracker.latestFactoryRun(escalateMissing.key)?.status, "running");
  assert.deepEqual(launched, []);

  // At 2-minute grace window: missing threads are reclaimed -> retry_wait & needs_human -> WIP slot freed!
  clock += 60_000;
  await engine.tick();
  assert.equal(tracker.latestFactoryRun(retryMissing.key)?.status, "retry_wait");
  assert.equal(tracker.latestFactoryRun(retryMissing.key)?.attempt, 2);
  assert.equal(tracker.latestFactoryRun(retryMissing.key)?.threadId, null);
  assert.equal(tracker.latestFactoryRun(escalateMissing.key)?.status, "needs_human");
  assert.equal(tracker.get(escalateMissing.key).status, "In review");
  assert.deepEqual(launched, [queuedBehind.key]);

  // Explicit deletedThreadIds reclaims immediately even before 2-minute grace window.
  const [rDel] = tracker.enqueueFactoryRuns({ keys: [deletedImmediate.key] });
  tracker.updateFactoryRun(rDel.id, {
    status: "running",
    threadId: "thr-deleted-now",
    startedAt: new Date(clock).toISOString(),
    attempt: 2,
    maxAttempts: 2,
  });
  deletedIds.add("thr-deleted-now");
  clock += 5_000;
  await engine.tick();
  assert.equal(tracker.latestFactoryRun(deletedImmediate.key)?.status, "needs_human");
});

test("performAction cancel, retry, and move_lane(queue) interrupt active T3 sessions and pause Waiting PRs", async (t) => {
  const { db, tracker, create } = setupDb(t);
  tracker.saveFactory({
    project: "KES",
    mode: "paused",
    autonomy: "supervised",
    maxConcurrency: 4,
    providerPool: ["codex/gpt-6.3-astra"],
    verifyCommand: "",
  });

  const stoppedTargets: StopTarget[] = [];
  let stopResponse: { authorize: string } | { failures: { key: string; message: string }[] } = {
    failures: [],
  };

  const engine = new FactoryEngine(db, {
    syncStages: true,
    stopSessions: async (_tracker, targets) => {
      stoppedTargets.push(...targets);
      return stopResponse;
    },
  });

  // 1. Waiting PR paused on cancel via stopLocal.
  const waitingPrCancel = create("Waiting PR cancel", { status: "In review", assignee: "AI" });
  db.prepare(
    "INSERT INTO pull_requests(key,repo,branch,sha,number,status,message,lease) VALUES(?,'acme/repo','kestrel/kes-1-11111111',?,1,'Waiting','Waiting for checks',0)",
  ).run(waitingPrCancel.key, "a".repeat(40));
  tracker.enqueueFactoryRuns({ keys: [waitingPrCancel.key], stage: "integrate" });

  await engine.performAction(tracker, { action: "cancel", key: waitingPrCancel.key });
  assert.equal(tracker.get(waitingPrCancel.key).prStatus, "Needs attention");
  assert.equal(tracker.get(waitingPrCancel.key).prMessage, "Auto-merge paused.");
  assert.equal(tracker.latestFactoryRun(waitingPrCancel.key)?.status, "canceled");

  // 2. Waiting PR paused on move_lane("queue") and issue moves back to Todo.
  const waitingPrQueue = create("Waiting PR queue", { status: "In review", assignee: "AI" });
  db.prepare(
    "INSERT INTO pull_requests(key,repo,branch,sha,number,status,message,lease) VALUES(?,'acme/repo','kestrel/kes-2-22222222',?,2,'Waiting','Waiting for checks',0)",
  ).run(waitingPrQueue.key, "b".repeat(40));
  tracker.enqueueFactoryRuns({ keys: [waitingPrQueue.key], stage: "integrate" });

  await engine.performAction(tracker, { action: "move_lane", key: waitingPrQueue.key, lane: "queue" });
  assert.equal(tracker.get(waitingPrQueue.key).prStatus, "Needs attention");
  assert.equal(tracker.get(waitingPrQueue.key).status, "Todo");

  // 3. Active T3 session: authorize required throws Problem and leaves factory run active.
  const activeSession = create("Active session", { status: "In progress", assignee: "AI" });
  db.prepare(
    "INSERT INTO resolution_sessions(key,thread,status,branch,started,model) VALUES(?,'thr-act','running','kestrel/kes-3-33333333',?,'codex/gpt-6.3-astra')",
  ).run(activeSession.key, new Date().toISOString());
  const [actRun] = tracker.enqueueFactoryRuns({ keys: [activeSession.key], stage: "implement" });
  tracker.updateFactoryRun(actRun.id, { status: "running", threadId: "thr-act" });

  stopResponse = { authorize: "http://127.0.0.1:9999/oauth" };
  await assert.rejects(
    () => engine.performAction(tracker, { action: "cancel", key: activeSession.key }),
    (err: unknown) => err instanceof Problem && err.status === 409,
  );
  assert.equal(tracker.latestFactoryRun(activeSession.key)?.status, "running");

  // Interrupt failure also throws Problem and preserves active run.
  stopResponse = { failures: [{ key: activeSession.key, message: "T3 interrupt timed out" }] };
  await assert.rejects(
    () => engine.performAction(tracker, { action: "retry", key: activeSession.key }),
    (err: unknown) => err instanceof Problem && /T3 interrupt timed out/.test(err.message),
  );
  assert.equal(tracker.latestFactoryRun(activeSession.key)?.status, "running");

  // Successful session interrupt cancels active run and completes retry.
  stopResponse = { failures: [] };
  await engine.performAction(tracker, { action: "retry", key: activeSession.key });
  assert.ok(
    stoppedTargets.some((target) => target.key === activeSession.key && target.target === "session"),
  );
  assert.equal(tracker.latestFactoryRun(activeSession.key)?.status, "queued");
});

test("defaultLaunchReview fails closed without forging pass and passes inspected Snapshot once", async (t) => {
  const { db, tracker, create } = setupDb(t);
  db.prepare("UPDATE projects SET path='/tmp/fake-review-repo' WHERE key='KES'").run();
  tracker.saveFactory({
    project: "KES",
    mode: "running",
    autonomy: "auto_merge",
    maxConcurrency: 4,
    providerPool: ["codex/gpt-6.3-astra", "claudeAgent/claude-opus-5-6"],
    verifyCommand: "",
    reviewModel: "claudeAgent/claude-opus-5-6",
    maxAttempts: 3,
  });

  const fakeSnapshot: Snapshot = {
    root: "/tmp/fake-review-repo",
    worktree: "/tmp/wt/KES-1",
    dirty: false,
    originRepo: "acme/repo",
    repo: "acme/repo",
    branch: "kestrel/kes-1-12345678",
    head: "a".repeat(40),
    tree: "b".repeat(40),
    base: "c".repeat(40),
    files: ["src/index.ts"],
    stats: "1 file changed, 10 insertions(+)",
  };

  // 1. Default review runner (no launchReview override) must fail closed to needs_human immediately!
  const closedIssue = create("Default review fails closed", { project: "KES" });
  tracker.enqueueFactoryRuns({ keys: [closedIssue.key], stage: "review" });

  let inspectCalls = 0;
  let integrateCalls = 0;
  const closedEngine = new FactoryEngine(db, {
    syncStages: true,
    inspectWorktree: async () => {
      inspectCalls++;
      return fakeSnapshot;
    },
    integratePr: async () => {
      integrateCalls++;
      return { status: "merged", message: "Should never merge" };
    },
  });

  await closedEngine.tick();
  assert.equal(inspectCalls, 1, "inspectWorktree must run exactly once (no double scan)");
  assert.equal(integrateCalls, 0, "default review must never rubber-stamp into integrate");
  assert.equal(tracker.latestFactoryRun(closedIssue.key)?.status, "needs_human");
  assert.equal(tracker.get(closedIssue.key).status, "In review");
  assert.match(tracker.latestFactoryRun(closedIssue.key)?.error ?? "", /review runner|manual/i);

  // 2. Custom launchReview receives the already-inspected Snapshot as 4th argument.
  const customIssue = create("Custom review gets snapshot", { project: "KES" });
  tracker.enqueueFactoryRuns({ keys: [customIssue.key], stage: "review" });
  let receivedSnapshot: Snapshot | null | undefined;
  let customInspectCalls = 0;

  const customEngine = new FactoryEngine(db, {
    syncStages: true,
    inspectWorktree: async () => {
      customInspectCalls++;
      return fakeSnapshot;
    },
    launchReview: async (_tracker, _run, _selection, snapshot) => {
      receivedSnapshot = snapshot;
      return { ok: true, summary: "Verified snapshot review" };
    },
    integratePr: async () => ({ status: "merged", message: "Merged" }),
  });

  await customEngine.tick();
  assert.equal(customInspectCalls, 1);
  assert.deepEqual(receivedSnapshot, fakeSnapshot);
  assert.equal(tracker.get(customIssue.key).status, "Done");
});

test("review cooldown does not spin, atomic updateRunningT3Run prevents leaked leases, workspaceConcurrencyCap honors running project overrides, and dispatch_now rejects paused/draining", async (t) => {
  const { db, tracker, create } = setupDb(t);

  // 1. Review cooldown does not spin-loop when implement provider is healthy and reviewModel provider is cooled down.
  tracker.saveFactory({
    project: "KES",
    mode: "running",
    autonomy: "supervised",
    maxConcurrency: 4,
    providerPool: ["codex/gpt-6.3-astra"],
    verifyCommand: "",
    reviewModel: "claudeAgent/claude-opus-5-6",
  });

  let clock = Date.parse("2027-02-01T00:00:00.000Z");
  const reviewCoolIssue = create("Review cooldown", { project: "KES" });
  const [revRun] = tracker.enqueueFactoryRuns({ keys: [reviewCoolIssue.key], stage: "review" });
  tracker.updateFactoryRun(revRun.id, { provider: "codex", model: "gpt-6.3-astra" });

  let reviewCalls = 0;
  const coolEngine = new FactoryEngine(db, {
    syncStages: true,
    now: () => clock,
    launchReview: async () => {
      reviewCalls++;
      return { ok: true, summary: "Reviewed" };
    },
  });
  const resetIso = new Date(clock + 5 * 60_000).toISOString();
  coolEngine.pool.markRateLimited("claudeAgent", resetIso, clock);

  await coolEngine.tick();
  assert.equal(reviewCalls, 0);
  const afterCooldown = tracker.latestFactoryRun(reviewCoolIssue.key);
  assert.equal(afterCooldown?.status, "retry_wait");
  assert.equal(afterCooldown?.nextRetryAt, resetIso, "nextRetryAt must match review provider cooldown");

  // Second tick before cooldown expires must NOT rewrite the row (no spin-loop).
  const revBefore = tracker.settings().revision;
  clock += 1000;
  await coolEngine.tick();
  assert.equal(tracker.settings().revision, revBefore, "cooldown wait must not spin DB writes");

  // 2. Atomic updateRunningT3Run leaves zero leaked leases when threadId changes concurrently during poll.
  const raceIssue = create("Concurrent thread mismatch", { project: "KES" });
  const [raceRun] = tracker.enqueueFactoryRuns({ keys: [raceIssue.key], stage: "implement" });
  tracker.updateFactoryRun(raceRun.id, {
    status: "running",
    threadId: "thr-old",
    startedAt: new Date(clock).toISOString(),
  });

  const raceEngine = new FactoryEngine(db, {
    syncStages: true,
    now: () => clock,
    pollThreads: async () => {
      // Simulate concurrent update changing threadId before updateRunningT3Run commits.
      db.prepare("UPDATE factory_runs SET threadId='thr-new' WHERE id=?").run(raceRun.id);
      return {
        source: "sqlite",
        threads: new Map([
          [
            "thr-old",
            {
              threadId: "thr-old",
              status: "completed",
              branch: "kestrel/kes-99-12345678",
              pendingRequestCount: 0,
              updatedAt: new Date(clock).toISOString(),
              error: null,
            },
          ],
        ]),
      };
    },
  });

  await raceEngine.tick();
  const raceAfter = tracker.latestFactoryRun(raceIssue.key);
  assert.equal(raceAfter?.status, "running", "atomic CAS must not leave run stuck in leased");
  assert.equal(raceAfter?.leaseUntil, 0, "atomic CAS must not leak a lease");
  assert.equal(raceAfter?.threadId, "thr-new");

  // 3. workspaceConcurrencyCap honors running project overrides when persisted default config is paused.
  tracker.cancelActiveRuns(reviewCoolIssue.key);
  tracker.cancelActiveRuns(raceIssue.key);
  tracker.saveFactory({
    project: null,
    mode: "paused",
    autonomy: "supervised",
    maxConcurrency: 2,
    providerPool: ["codex/gpt-6.3-astra"],
    verifyCommand: "",
  });
  tracker.saveFactory({
    project: "KES",
    mode: "running",
    autonomy: "supervised",
    maxConcurrency: 3,
    providerPool: ["codex/gpt-6.3-astra"],
    verifyCommand: "",
  });
  tracker.saveFactory({
    project: "WEB",
    mode: "running",
    autonomy: "supervised",
    maxConcurrency: 3,
    providerPool: ["codex/gpt-6.3-astra"],
    verifyCommand: "",
  });

  const capIssues = [
    create("KES 1", { project: "KES" }),
    create("KES 2", { project: "KES" }),
    create("KES 3", { project: "KES" }),
    create("WEB 1", { project: "WEB" }),
    create("WEB 2", { project: "WEB" }),
    create("WEB 3", { project: "WEB" }),
  ];
  tracker.enqueueFactoryRuns({ keys: capIssues.map((i) => i.key) });

  const dispatchedCap: string[] = [];
  const capEngine = new FactoryEngine(db, {
    syncStages: true,
    launchImplement: async (_tracker, run) => {
      dispatchedCap.push(run.issueKey);
      return {
        threadId: `cap-${dispatchedCap.length}`,
        branch: `kestrel/${run.issueKey.toLowerCase()}-12345678`,
        worktreePath: null,
        link: null,
      };
    },
  });

  assert.equal(capEngine.snapshot(tracker).telemetry.maxConcurrency, 6);
  await capEngine.tick();
  assert.equal(
    dispatchedCap.length,
    6,
    "workspace cap must sum running project overrides (3+3=6) when default config is paused",
  );

  // 4. dispatch_now (and move_lane implementing) rejected with 409 when paused or draining.
  const infIssue = create("Blocked by paused/draining", { project: "INF" });
  await assert.rejects(
    () => capEngine.performAction(tracker, { action: "dispatch_now", key: infIssue.key }),
    (err: unknown) =>
      err instanceof Problem &&
      err.status === 409 &&
      err.message === "Factory is paused or draining. Switch mode to Running before dispatching.",
  );

  tracker.setFactoryMode("INF", "draining");
  await assert.rejects(
    () =>
      capEngine.performAction(tracker, {
        action: "move_lane",
        key: infIssue.key,
        lane: "implementing",
      }),
    (err: unknown) =>
      err instanceof Problem &&
      err.status === 409 &&
      err.message === "Factory is paused or draining. Switch mode to Running before dispatching.",
  );
});
