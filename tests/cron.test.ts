import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { CronScheduler } from "../src/server/cron";
import { openDatabase } from "../src/server/storage";
import { Tracker } from "../src/server/tracker";
import type { WorktreeGcOptions, WorktreeGcReport } from "../src/server/worktree-gc";
import { type CronJob, createIssue } from "../src/shared/model";
import { addTeam } from "./team";

function setup(t: TestContext) {
  const db = openDatabase(":memory:");
  addTeam(db);
  t.after(() => db.close());
  const tracker = new Tracker(db, "team");
  tracker.clearExamples();
  const personal = new Tracker(db, "personal");
  personal.clearExamples();

  const create = (title: string, extra: Record<string, unknown> = {}) =>
    tracker.create(createIssue.parse({ title, project: "KES", ...extra }));

  return { db, tracker, personal, create };
}

function setT3Enabled(db: ReturnType<typeof openDatabase>, enabled: boolean) {
  db.prepare(
    "UPDATE settings SET options=json_set(options,'$.t3Enabled',json(?)),revision=revision+1",
  ).run(JSON.stringify(enabled));
}

test("tick executes due jobs, skips future and disabled jobs, and avoids catch-up storm after sleep", async (t) => {
  const { db, tracker } = setup(t);
  let now = new Date("2026-12-29T12:27:10.000Z");

  const executedNames: string[] = [];
  const scheduler = new CronScheduler(db, {
    now: () => now,
    runAgent: async (job) => {
      executedNames.push(job.name);
      return `Ran ${job.name}`;
    },
  });

  // Missed 5 windows (12:05, 12:10, 12:15, 12:20, 12:25) while Mac slept.
  const missedJob = tracker.createCronJob(
    { name: "Missed sweep", schedule: "*/5 * * * *", kind: "custom_agent", prompt: "check" },
    "2026-12-29T12:05:00.000Z",
  );
  const futureJob = tracker.createCronJob(
    { name: "Future sweep", schedule: "*/5 * * * *", kind: "custom_agent", prompt: "later" },
    "2026-12-29T12:30:00.000Z",
  );
  const disabledJob = tracker.createCronJob(
    {
      name: "Disabled sweep",
      schedule: "*/5 * * * *",
      kind: "custom_agent",
      prompt: "off",
      enabled: false,
    },
    "2026-12-29T12:00:00.000Z",
  );

  const first = await scheduler.tick();
  assert.equal(first.checked, 1);
  assert.equal(first.executed, 1);
  assert.equal(first.skipped, 0);
  assert.equal(first.failed, 0);
  assert.equal(first.runs.length, 1);
  assert.equal(first.runs[0]?.jobId, missedJob.id);
  assert.equal(first.runs[0]?.scheduledFor, "2026-12-29T12:05:00.000Z");
  assert.equal(first.runs[0]?.status, "ok");
  assert.equal(first.runs[0]?.summary, "Ran Missed sweep");
  assert.deepEqual(executedNames, ["Missed sweep"]);

  // Next run jumps past now (12:30:00Z), not 12:10:00Z.
  assert.equal(tracker.cronJob(missedJob.id).nextRunAt, "2026-12-29T12:30:00.000Z");
  assert.equal(tracker.cronJob(futureJob.id).nextRunAt, "2026-12-29T12:30:00.000Z");
  assert.equal(tracker.cronJob(disabledJob.id).lastRunAt, null);

  // Ticking again 30 seconds later does not catch up missed windows.
  now = new Date("2026-12-29T12:27:40.000Z");
  const second = await scheduler.tick();
  assert.equal(second.checked, 0);
  assert.equal(second.executed, 0);
  assert.deepEqual(executedNames, ["Missed sweep"]);

  // At 12:30:00Z both enabled jobs become due.
  now = new Date("2026-12-29T12:30:00.000Z");
  const third = await scheduler.tick();
  assert.equal(third.checked, 2);
  assert.equal(third.executed, 2);
  assert.deepEqual(executedNames, ["Missed sweep", "Missed sweep", "Future sweep"]);
  assert.equal(tracker.cronJob(missedJob.id).nextRunAt, "2026-12-29T12:35:00.000Z");
  assert.equal(tracker.cronJob(futureJob.id).nextRunAt, "2026-12-29T12:35:00.000Z");
});

test("tick is idempotent per (jobId, scheduledFor) across crashes, restarts, and overlapping ticks", async (t) => {
  const { db, tracker } = setup(t);
  const slot = "2026-12-29T12:00:00.000Z";
  let now = new Date("2026-12-29T12:00:15.000Z");
  let handlerCalls = 0;

  const job = tracker.createCronJob(
    { name: "Idempotent job", schedule: "@every 5m", kind: "custom_agent", prompt: "ping" },
    slot,
  );

  // Simulate a prior process that claimed the slot and crashed before advancing nextRunAt.
  db.prepare(
    "INSERT INTO cron_runs(jobId,scheduledFor,status,summary,startedAt) VALUES(?,?,'running','',?)",
  ).run(job.id, slot, "2026-12-29T12:00:05.000Z");

  const afterRestart = new CronScheduler(db, {
    now: () => now,
    runAgent: async () => {
      handlerCalls += 1;
      return "should not run";
    },
  });

  const first = await afterRestart.tick();
  assert.equal(first.checked, 1);
  assert.equal(first.executed, 0);
  assert.equal(first.skipped, 1);
  assert.equal(first.failed, 0);
  assert.equal(first.runs.length, 0);
  assert.equal(handlerCalls, 0);
  // Stuck nextRunAt was still pushed forward past now.
  assert.equal(tracker.cronJob(job.id).nextRunAt, "2026-12-29T12:05:00.000Z");

  // Even if nextRunAt is manually rewound to the same slot, it still will not run twice.
  db.prepare("UPDATE cron_jobs SET nextRunAt=? WHERE id=?").run(slot, job.id);
  const replay = await afterRestart.tick();
  assert.equal(replay.checked, 1);
  assert.equal(replay.executed, 0);
  assert.equal(replay.skipped, 1);
  assert.equal(handlerCalls, 0);
  assert.equal(tracker.cronJob(job.id).nextRunAt, "2026-12-29T12:05:00.000Z");

  // Overlapping concurrent tick() calls coalesce without executing the job twice.
  now = new Date("2026-12-29T12:05:00.000Z");
  let releaseHandler!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseHandler = resolve;
  });
  let slowCalls = 0;

  const concurrent = new CronScheduler(db, {
    now: () => now,
    runAgent: async () => {
      slowCalls += 1;
      await gate;
      return "finished once";
    },
  });

  const p1 = concurrent.tick();
  const p2 = concurrent.tick();
  releaseHandler();
  const [r1, r2] = await Promise.all([p1, p2]);

  assert.equal(slowCalls, 1);
  assert.equal(r1.executed, 1);
  assert.equal(r2.executed, 1);
  assert.equal(tracker.cronRuns(job.id).length, 2);
});

test("dispatch_sweep enqueues only unblocked Todo AI issues in running factories in priority and due order", async (t) => {
  const { db, tracker, create } = setup(t);
  const now = new Date("2026-12-29T12:00:00.000Z");

  // KES is running, WEB is paused, INF is draining.
  tracker.saveFactory({ project: null, mode: "paused" });
  tracker.saveFactory({ project: "KES", mode: "running" });
  tracker.saveFactory({ project: "WEB", mode: "paused" });
  tracker.saveFactory({ project: "INF", mode: "draining" });

  const openBlocker = create("Open blocker", { status: "In progress", assignee: "Me" });
  const doneBlocker = create("Done blocker", { status: "Done", assignee: "Me" });

  const lowEarly = create("Low early", {
    status: "Todo",
    assignee: "AI",
    priority: "Low",
    due: "2026-12-30",
  });
  const urgentLate = create("Urgent late", {
    status: "Todo",
    assignee: "AI",
    priority: "Urgent",
    due: "2027-01-10",
  });
  const urgentEarly = create("Urgent early", {
    status: "Todo",
    assignee: "AI",
    priority: "Urgent",
    due: "2027-01-02",
    blockedBy: doneBlocker.key,
  });

  // Excluded cases in KES:
  create("Blocked issue", {
    status: "Todo",
    assignee: "AI",
    priority: "Urgent",
    blockedBy: openBlocker.key,
  });
  const archived = create("Archived issue", { status: "Todo", assignee: "AI", priority: "Urgent" });
  tracker.update({ key: archived.key, version: archived.version, changes: { archived: true } });
  const example = create("Example issue", { status: "Todo", assignee: "AI", priority: "Urgent" });
  db.prepare("UPDATE issues SET example=1 WHERE key=?").run(example.key);
  create("Human Todo", { status: "Todo", assignee: "Me", priority: "Urgent" });
  create("Backlog AI", { status: "Backlog", assignee: "AI", priority: "Urgent" });
  create("In progress AI", { status: "In progress", assignee: "AI", priority: "Urgent" });

  const activeRunIssue = create("Already queued", {
    status: "Todo",
    assignee: "AI",
    priority: "Urgent",
  });
  tracker.enqueueFactoryRuns({ keys: [activeRunIssue.key] });

  const activeSessionIssue = create("Active session", {
    status: "Todo",
    assignee: "AI",
    priority: "Urgent",
  });
  db.prepare(
    "INSERT INTO resolution_sessions(key,thread,status,branch,started) VALUES(?,'thr-1','running','kestrel/kes-active',?)",
  ).run(activeSessionIssue.key, now.toISOString());

  const canceledRunIssue = create("Previously canceled", {
    status: "Todo",
    assignee: "AI",
    priority: "High",
  });
  tracker.enqueueFactoryRuns({ keys: [canceledRunIssue.key] });
  tracker.cancelActiveRuns(canceledRunIssue.key);

  // Issues in paused/draining factories should not be enqueued.
  const pausedWeb = create("Paused web issue", {
    project: "WEB",
    status: "Todo",
    assignee: "AI",
    priority: "Urgent",
  });
  const drainingInf = create("Draining inf issue", {
    project: "INF",
    status: "Todo",
    assignee: "AI",
    priority: "Urgent",
  });

  const job = tracker.createCronJob(
    { name: "Workspace dispatch", schedule: "@every 60s", kind: "dispatch_sweep" },
    now.toISOString(),
  );

  const scheduler = new CronScheduler(db, { now: () => now });
  const first = await scheduler.tick();
  assert.equal(first.executed, 1);
  assert.equal(first.runs[0]?.summary, "Enqueued 4 issues");

  // New queued runs (excluding the pre-existing activeRunIssue) are ordered by priority then due date.
  const newlyQueued = tracker
    .factoryRuns(undefined, 50)
    .filter((r) => r.status === "queued" && r.issueKey !== activeRunIssue.key)
    .sort((a, b) => a.id - b.id)
    .map((r) => r.issueKey);
  assert.deepEqual(newlyQueued, [urgentEarly.key, urgentLate.key, canceledRunIssue.key, lowEarly.key]);
  assert.equal(tracker.latestFactoryRun(pausedWeb.key), null);
  assert.equal(tracker.latestFactoryRun(drainingInf.key), null);

  // A second run with no new eligible issues reports synced.
  const second = await scheduler.runNow(tracker, job.id);
  assert.equal(second.status, "ok");
  assert.equal(second.summary, "Queue already synced (0 new)");

  // Scoped job.project only dispatches that project even when workspace default is running.
  tracker.saveFactory({ project: null, mode: "running" });
  tracker.saveFactory({ project: "WEB", mode: "running" });
  const kesOnly = create("KES scoped", { project: "KES", status: "Todo", assignee: "AI" });
  const webScopedJob = tracker.createCronJob(
    { project: "WEB", name: "WEB dispatch", schedule: "@every 60s", kind: "dispatch_sweep" },
    now.toISOString(),
  );
  const scopedRun = await scheduler.runNow(tracker, webScopedJob.id);
  assert.equal(scopedRun.status, "ok");
  assert.equal(scopedRun.summary, "Enqueued 1 issue");
  assert.equal(tracker.latestFactoryRun(pausedWeb.key)?.status, "queued");
  assert.equal(tracker.latestFactoryRun(kesOnly.key), null);
});

test("worktree_gc invokes pruneWorktrees with project and timestamp and records summary", async (t) => {
  const { db, tracker } = setup(t);
  const now = new Date("2026-12-29T14:00:00.000Z");
  const received: { space: string; options: WorktreeGcOptions | undefined }[] = [];

  const scheduler = new CronScheduler(db, {
    now: () => now,
    pruneWorktrees: async (targetTracker, options): Promise<WorktreeGcReport> => {
      received.push({ space: targetTracker.space, options });
      return {
        scanned: 5,
        removed: [
          {
            project: "KES",
            path: "/tmp/wt-1",
            branch: "kestrel/kes-1-a1b2c3d4",
            bytes: 2 * 1024 * 1024,
            reason: "Removed",
          },
          {
            project: "KES",
            path: "/tmp/wt-2",
            branch: "kestrel/kes-2-deadbeef",
            bytes: 1.5 * 1024 * 1024,
            reason: "Removed",
          },
        ],
        skipped: [
          {
            project: "KES",
            path: "/tmp/wt-3",
            branch: "kestrel/kes-3-11111111",
            bytes: 512 * 1024,
            reason: "Active",
          },
        ],
        freedBytes: 3.5 * 1024 * 1024,
        errors: [],
      };
    },
  });

  const job = tracker.createCronJob(
    { project: "KES", name: "Prune KES worktrees", schedule: "@hourly", kind: "worktree_gc" },
    now.toISOString(),
  );

  const report = await scheduler.tick();
  assert.equal(report.executed, 1);
  assert.equal(received.length, 1);
  assert.equal(received[0]?.space, "team");
  assert.deepEqual(received[0]?.options, { project: "KES", now: now.getTime() });
  assert.equal(report.runs[0]?.status, "ok");
  assert.equal(report.runs[0]?.summary, "Removed 2, skipped 1 (3.5 MB freed)");
  assert.equal(tracker.cronRuns(job.id)[0]?.summary, "Removed 2, skipped 1 (3.5 MB freed)");
});

test("pr_integrate polls reviews, skips supervised projects, and respects allowImportedAutoMerge", async (t) => {
  const { db, tracker, create } = setup(t);
  const now = new Date("2026-12-29T15:00:00.000Z");

  // KES: running + auto_merge, allowImportedAutoMerge=false
  // WEB: running + auto_pr, allowImportedAutoMerge=true
  // INF: running + supervised
  tracker.saveFactory({ project: null, mode: "paused" });
  tracker.saveFactory({
    project: "KES",
    mode: "running",
    autonomy: "auto_merge",
    allowImportedAutoMerge: false,
  });
  tracker.saveFactory({
    project: "WEB",
    mode: "running",
    autonomy: "auto_pr",
    allowImportedAutoMerge: true,
  });
  tracker.saveFactory({
    project: "INF",
    mode: "running",
    autonomy: "supervised",
    allowImportedAutoMerge: true,
  });

  const addCompletedSession = (key: string) => {
    db.prepare(
      "INSERT INTO resolution_sessions(key,thread,status,branch,started) VALUES(?,'thr-1','completed',?,?)",
    ).run(key, `kestrel/${key.toLowerCase()}-a1b2c3d4`, now.toISOString());
  };

  // Eligible local issue in KES.
  const kesLocal = create("Local ready", { project: "KES", status: "In review", assignee: "AI" });
  addCompletedSession(kesLocal.key);

  // Imported issue in KES should be skipped because allowImportedAutoMerge=false.
  const kesImported = create("Imported blocked", {
    project: "KES",
    status: "In review",
    assignee: "AI",
  });
  db.prepare("UPDATE issues SET source=? WHERE key=?").run(
    "https://github.com/acme/kes/issues/42",
    kesImported.key,
  );
  addCompletedSession(kesImported.key);

  // Incomplete session in KES should be skipped.
  const kesIncomplete = create("Still running", {
    project: "KES",
    status: "In review",
    assignee: "AI",
  });
  db.prepare(
    "INSERT INTO resolution_sessions(key,thread,status,branch,started) VALUES(?,'thr-2','running','kestrel/kes-inc',?)",
  ).run(kesIncomplete.key, now.toISOString());

  // Already has PR waiting in KES should be skipped.
  const kesExistingPr = create("Already waiting", {
    project: "KES",
    status: "In review",
    assignee: "AI",
  });
  addCompletedSession(kesExistingPr.key);
  db.prepare(
    "INSERT INTO pull_requests(key,repo,branch,sha,number,status,message) VALUES(?,'acme/kes','kestrel/kes-pr',?,12,'Waiting','Checks running')",
  ).run(kesExistingPr.key, "a".repeat(40));

  // Imported issue in WEB should be enqueued because allowImportedAutoMerge=true.
  const webImported = create("Imported allowed", {
    project: "WEB",
    status: "In review",
    assignee: "AI",
  });
  db.prepare("UPDATE issues SET source=? WHERE key=?").run(
    "https://github.com/acme/web/issues/9",
    webImported.key,
  );
  addCompletedSession(webImported.key);

  // Completed issue in supervised INF should be skipped.
  const infSupervised = create("Supervised issue", {
    project: "INF",
    status: "In review",
    assignee: "AI",
  });
  addCompletedSession(infSupervised.key);

  let pollCalls = 0;
  const scheduler = new CronScheduler(db, {
    now: () => now,
    pollReviews: async () => {
      pollCalls += 1;
    },
  });

  const job = tracker.createCronJob(
    { name: "Integrate PRs", schedule: "@every 60s", kind: "pr_integrate" },
    now.toISOString(),
  );

  const report = await scheduler.tick();
  assert.equal(pollCalls, 1);
  assert.equal(report.executed, 1);
  assert.equal(report.runs[0]?.summary, "Polled reviews; enqueued 2 integrate runs");

  assert.equal(tracker.latestFactoryRun(kesLocal.key)?.stage, "integrate");
  assert.equal(tracker.latestFactoryRun(kesLocal.key)?.status, "queued");
  assert.equal(tracker.latestFactoryRun(webImported.key)?.stage, "integrate");
  assert.equal(tracker.latestFactoryRun(webImported.key)?.status, "queued");

  assert.equal(tracker.latestFactoryRun(kesImported.key), null);
  assert.equal(tracker.latestFactoryRun(kesIncomplete.key), null);
  assert.equal(tracker.latestFactoryRun(kesExistingPr.key), null);
  assert.equal(tracker.latestFactoryRun(infSupervised.key), null);

  // Once allowImportedAutoMerge is enabled for KES, the next run picks up kesImported.
  tracker.saveFactory({
    project: "KES",
    mode: "running",
    autonomy: "auto_merge",
    allowImportedAutoMerge: true,
  });
  const second = await scheduler.runNow(tracker, job.id);
  assert.equal(pollCalls, 2);
  assert.equal(second.status, "ok");
  assert.equal(second.summary, "Polled reviews; enqueued 1 integrate run");
  assert.equal(tracker.latestFactoryRun(kesImported.key)?.stage, "integrate");

  // Failed/needs_human integrate runs are not re-enqueued in a loop on subsequent runs.
  const kesImportedRun = tracker.latestFactoryRun(kesImported.key);
  assert.ok(kesImportedRun);
  tracker.updateFactoryRun(kesImportedRun.id, {
    status: "needs_human",
    error: "Checks failed",
    finishedAt: now.toISOString(),
  });
  const third = await scheduler.runNow(tracker, job.id);
  assert.equal(third.summary, "Polled reviews; 0 integrate runs queued");
  assert.equal(tracker.latestFactoryRun(kesImported.key)?.status, "needs_human");

  // Project-scoped pr_integrate ignores other projects and paused projects.
  const pausedWeb = create("Passed in paused WEB", {
    project: "WEB",
    status: "In review",
    assignee: "AI",
  });
  addCompletedSession(pausedWeb.key);
  tracker.setFactoryMode("WEB", "paused");
  const webIntegrateJob = tracker.createCronJob(
    { project: "WEB", name: "WEB integrate", schedule: "@every 60s", kind: "pr_integrate" },
    now.toISOString(),
  );
  const pausedResult = await scheduler.runNow(tracker, webIntegrateJob.id);
  assert.equal(pausedResult.summary, "Polled reviews; 0 integrate runs queued");
  assert.equal(tracker.latestFactoryRun(pausedWeb.key), null);
});

test("runNow executes a paused future job on demand without mutating nextRunAt", async (t) => {
  const { db, tracker } = setup(t);
  const now = new Date("2026-12-29T16:00:00.000Z");
  const futureSlot = "2026-12-30T00:00:00.000Z";

  const seen: { job: CronJob; root: string | null }[] = [];
  tracker.saveProject({ ...tracker.project("KES"), path: "/tmp/fake-kes-repo" }, true);

  const scheduler = new CronScheduler(db, {
    now: () => now,
    runAgent: async (job, _tracker, projectRoot) => {
      seen.push({ job, root: projectRoot });
      return "Audit complete";
    },
  });

  const job = tracker.createCronJob(
    {
      project: "KES",
      name: "Nightly audit",
      schedule: "@daily",
      kind: "repo_audit",
      prompt: "Check dependencies",
      enabled: false,
    },
    futureSlot,
  );

  const run = await scheduler.runNow(tracker, job.id);
  assert.equal(seen.length, 1);
  assert.equal(seen[0]?.job.id, job.id);
  assert.equal(seen[0]?.root, "/tmp/fake-kes-repo");
  assert.equal(run.status, "ok");
  assert.equal(run.summary, "Audit complete");
  assert.match(run.scheduledFor, /^manual:2026-12-29T16:00:00\.000Z:[a-f0-9]{8}$/);
  assert.ok(run.finishedAt);

  const after = tracker.cronJob(job.id);
  assert.equal(after.nextRunAt, futureSlot);
  assert.equal(after.enabled, false);
  assert.equal(after.lastStatus, "ok");
  assert.equal(after.lastError, null);

  // Two manual runs at the exact same timestamp never collide.
  const secondRun = await scheduler.runNow(tracker, job.id);
  assert.notEqual(secondRun.scheduledFor, run.scheduledFor);
  assert.equal(tracker.cronRuns(job.id).length, 2);

  // A failing runNow records failure and lastError without disturbing nextRunAt.
  const failingScheduler = new CronScheduler(db, {
    now: () => now,
    runAgent: async () => {
      throw new Error("Manual run failure");
    },
  });
  const failedRun = await failingScheduler.runNow(tracker, job.id);
  assert.equal(failedRun.status, "failed");
  assert.equal(failedRun.summary, "Manual run failure");
  assert.equal(tracker.cronJob(job.id).nextRunAt, futureSlot);
  assert.equal(tracker.cronJob(job.id).lastStatus, "failed");
  assert.equal(tracker.cronJob(job.id).lastError, "Manual run failure");
});

test("default repo_audit and custom_agent handlers skip cleanly when unconfigured and create plans when ready", async (t) => {
  const { db, tracker } = setup(t);
  const now = new Date("2026-12-29T17:00:00.000Z");
  const scheduler = new CronScheduler(db, { now: () => now });

  // Unconnected repo_audit skips cleanly without failing.
  const auditJob = tracker.createCronJob(
    { project: "KES", name: "Repo audit", schedule: "@daily", kind: "repo_audit" },
    now.toISOString(),
  );
  const skippedNoRepo = await scheduler.runNow(tracker, auditJob.id);
  assert.equal(skippedNoRepo.status, "skipped");
  assert.match(skippedNoRepo.summary, /connected project/i);

  // Connect project, disable T3 -> still skipped cleanly.
  tracker.saveProject({ ...tracker.project("KES"), path: "/tmp/kes-connected" }, true);
  setT3Enabled(db, false);
  const skippedNoT3 = await scheduler.runNow(tracker, auditJob.id);
  assert.equal(skippedNoT3.status, "skipped");
  assert.match(skippedNoT3.summary, /T3 sessions are disabled/i);

  // Enable T3 -> creates a workspace plan for repo_audit.
  setT3Enabled(db, true);
  const okAudit = await scheduler.runNow(tracker, auditJob.id);
  assert.equal(okAudit.status, "ok");
  assert.match(okAudit.summary, /Created audit plan #\d+ for KES/);
  assert.equal(tracker.plans().length, 1);
  assert.equal(tracker.plans()[0]?.project, "KES");
  assert.equal(tracker.plans()[0]?.createdBy, "Kestrel Cron");

  // custom_agent without prompt skips; with prompt creates plan.
  const emptyAgent = tracker.createCronJob(
    { name: "Empty agent", schedule: "@daily", kind: "custom_agent", prompt: "" },
    now.toISOString(),
  );
  const skippedPrompt = await scheduler.runNow(tracker, emptyAgent.id);
  assert.equal(skippedPrompt.status, "skipped");

  const promptAgent = tracker.createCronJob(
    {
      name: "Deps check",
      schedule: "@daily",
      kind: "custom_agent",
      prompt: "Review outdated dependencies",
    },
    now.toISOString(),
  );
  const okAgent = await scheduler.runNow(tracker, promptAgent.id);
  assert.equal(okAgent.status, "ok");
  assert.match(okAgent.summary, /Created agent plan #\d+/);
  assert.equal(tracker.plans().length, 2);
});

test("failing handler and invalid schedule record failures without aborting subsequent due jobs", async (t) => {
  const { db, tracker } = setup(t);
  const now = new Date("2026-12-29T18:00:00.000Z");

  const invalidJob = tracker.createCronJob(
    { name: "Broken schedule", schedule: "not valid cron", kind: "custom_agent", prompt: "x" },
    "2026-12-29T17:58:00.000Z",
  );
  const failingJob = tracker.createCronJob(
    { name: "Failing job", schedule: "@every 5m", kind: "custom_agent", prompt: "boom" },
    "2026-12-29T17:59:00.000Z",
  );
  const healthyJob = tracker.createCronJob(
    { name: "Healthy job", schedule: "@every 5m", kind: "custom_agent", prompt: "ok" },
    "2026-12-29T18:00:00.000Z",
  );

  const scheduler = new CronScheduler(db, {
    now: () => now,
    runAgent: async (job) => {
      if (job.id === failingJob.id) throw new Error("Simulated provider outage");
      return `Completed ${job.name}`;
    },
  });

  const report = await scheduler.tick();
  assert.equal(report.checked, 3);
  assert.equal(report.executed, 1);
  assert.equal(report.skipped, 0);
  assert.equal(report.failed, 2);
  assert.equal(report.runs.length, 3);

  const afterInvalid = tracker.cronJob(invalidJob.id);
  assert.equal(afterInvalid.enabled, false);
  assert.equal(afterInvalid.lastStatus, "failed");
  assert.match(afterInvalid.lastError ?? "", /Invalid cron schedule/);

  const afterFailing = tracker.cronJob(failingJob.id);
  assert.equal(afterFailing.enabled, true);
  assert.equal(afterFailing.lastStatus, "failed");
  assert.equal(afterFailing.lastError, "Simulated provider outage");
  assert.equal(afterFailing.nextRunAt, "2026-12-29T18:05:00.000Z");
  assert.equal(tracker.cronRuns(failingJob.id)[0]?.status, "failed");

  const afterHealthy = tracker.cronJob(healthyJob.id);
  assert.equal(afterHealthy.lastStatus, "ok");
  assert.equal(afterHealthy.lastError, null);
  assert.equal(afterHealthy.nextRunAt, "2026-12-29T18:05:00.000Z");
});

test("tick recovers stale running cron_runs older than 30 minutes and isolates workspaces", async (t) => {
  const { db, tracker, personal } = setup(t);
  const now = new Date("2026-12-29T19:00:00.000Z");

  const staleJob = tracker.createCronJob(
    { name: "Stale job", schedule: "@hourly", kind: "custom_agent", prompt: "old" },
    "2026-12-29T20:00:00.000Z",
  );
  const freshJob = tracker.createCronJob(
    { name: "Fresh job", schedule: "@hourly", kind: "custom_agent", prompt: "fresh" },
    "2026-12-29T20:00:00.000Z",
  );
  const personalJob = personal.createCronJob(
    { name: "Personal sweep", schedule: "@every 5m", kind: "custom_agent", prompt: "mine" },
    "2026-12-29T19:00:00.000Z",
  );

  // 35 minutes old -> stale.
  db.prepare(
    "INSERT INTO cron_runs(jobId,scheduledFor,status,summary,startedAt) VALUES(?,?,'running','',?)",
  ).run(staleJob.id, "2026-12-29T18:00:00.000Z", "2026-12-29T18:25:00.000Z");
  db.prepare("UPDATE cron_jobs SET lastStatus='running',lastRunAt=? WHERE id=?").run(
    "2026-12-29T18:25:00.000Z",
    staleJob.id,
  );

  // 10 minutes old -> still active, must not be marked failed.
  db.prepare(
    "INSERT INTO cron_runs(jobId,scheduledFor,status,summary,startedAt) VALUES(?,?,'running','',?)",
  ).run(freshJob.id, "2026-12-29T18:50:00.000Z", "2026-12-29T18:50:00.000Z");
  db.prepare("UPDATE cron_jobs SET lastStatus='running',lastRunAt=? WHERE id=?").run(
    "2026-12-29T18:50:00.000Z",
    freshJob.id,
  );

  // Archived project's cron job must not run during tick().
  const archivedJob = tracker.createCronJob(
    { project: "INF", name: "Archived project job", schedule: "@every 5m", kind: "custom_agent" },
    "2026-12-29T18:00:00.000Z",
  );
  tracker.projectAction("INF", "archive");

  const ranWorkspaces: string[] = [];
  const scheduler = new CronScheduler(db, {
    now: () => now,
    runAgent: async (job, jobTracker) => {
      ranWorkspaces.push(`${jobTracker.space}:${job.name}`);
      return "done";
    },
  });

  const report = await scheduler.tick();
  assert.equal(report.checked, 1);
  assert.equal(report.executed, 1);
  assert.deepEqual(ranWorkspaces, ["personal:Personal sweep"]);
  assert.equal(personal.cronJob(personalJob.id).lastStatus, "ok");

  const staleRun = tracker.cronRuns(staleJob.id)[0];
  assert.equal(staleRun?.status, "failed");
  assert.equal(staleRun?.summary, "Interrupted by server restart");
  assert.equal(staleRun?.finishedAt, now.toISOString());
  assert.equal(tracker.cronJob(staleJob.id).lastStatus, "failed");
  assert.equal(tracker.cronJob(staleJob.id).lastError, "Interrupted by server restart");

  const freshRun = tracker.cronRuns(freshJob.id)[0];
  assert.equal(freshRun?.status, "running");
  assert.equal(freshRun?.finishedAt, null);
  assert.equal(tracker.cronJob(freshJob.id).lastStatus, "running");

  // Confirm archived job was never executed.
  const archivedCount = db
    .prepare("SELECT count(*) AS n FROM cron_runs WHERE jobId=?")
    .get(archivedJob.id)?.n;
  assert.equal(archivedCount, 0);
});

test("pr_integrate never enqueues issues whose latest factory run failed, needs_human, or was canceled at any stage", async (t) => {
  const { db, tracker, create } = setup(t);
  const now = new Date("2026-12-29T15:30:00.000Z");

  tracker.saveFactory({ project: null, mode: "paused" });
  tracker.saveFactory({
    project: "KES",
    mode: "running",
    autonomy: "auto_merge",
    verifyCommand: "",
    reviewModel: null,
  });

  const cases: Array<{ stage: string; status: string }> = [
    { stage: "verify", status: "failed" },
    { stage: "review", status: "needs_human" },
    { stage: "implement", status: "canceled" },
    { stage: "deconflict", status: "failed" },
    { stage: "integrate", status: "canceled" },
  ];

  const tracked: Array<{ key: string; latestId: number }> = [];
  for (const [index, entry] of cases.entries()) {
    const issue = create(`Blocked ${entry.stage} ${entry.status}`, {
      project: "KES",
      status: "In review",
      assignee: "AI",
    });
    db.prepare(
      "INSERT INTO resolution_sessions(key,thread,status,branch,started) VALUES(?,?,'completed',?,?)",
    ).run(
      issue.key,
      `thr-${index}`,
      `kestrel/${issue.key.toLowerCase()}-abcd000${index}`,
      now.toISOString(),
    );
    const inserted = db
      .prepare(
        `INSERT INTO factory_runs(issueKey,stage,attempt,maxAttempts,status,createdAt,finishedAt)
         VALUES(?,?,1,3,?,?,?)`,
      )
      .run(issue.key, entry.stage, entry.status, now.toISOString(), now.toISOString());
    tracked.push({ key: issue.key, latestId: Number(inserted.lastInsertRowid) });
  }

  const scheduler = new CronScheduler(db, { now: () => now, pollReviews: async () => {} });
  const job = tracker.createCronJob(
    { project: "KES", name: "Integrate gate", schedule: "@every 60s", kind: "pr_integrate" },
    now.toISOString(),
  );

  const run = await scheduler.runNow(tracker, job.id);
  assert.equal(run.status, "ok");
  assert.equal(run.summary, "Polled reviews; 0 integrate runs queued");
  for (const item of tracked) {
    assert.equal(tracker.latestFactoryRun(item.key)?.id, item.latestId);
  }
});

test("pr_integrate enforces verify and review pre-merge gates and re-gates after deconflict", async (t) => {
  const { db, tracker, create } = setup(t);
  const now = new Date("2026-12-29T15:45:00.000Z");

  tracker.saveFactory({ project: null, mode: "paused" });
  tracker.saveFactory({
    project: "KES",
    mode: "running",
    autonomy: "auto_merge",
    verifyCommand: "npm test",
    reviewModel: "claudeAgent/claude-opus-5-6",
  });
  tracker.saveFactory({
    project: "WEB",
    mode: "running",
    autonomy: "auto_merge",
    verifyCommand: "",
    reviewModel: "claudeAgent/claude-opus-5-6",
  });
  tracker.saveFactory({
    project: "INF",
    mode: "running",
    autonomy: "auto_merge",
    verifyCommand: "",
    reviewModel: null,
  });

  const addCompletedSession = (key: string) => {
    db.prepare(
      "INSERT INTO resolution_sessions(key,thread,status,branch,started) VALUES(?,'thr-gate','completed',?,?)",
    ).run(key, `kestrel/${key.toLowerCase()}-1234abcd`, now.toISOString());
  };

  const fullGate = create("Full pipeline issue", {
    project: "KES",
    status: "In review",
    assignee: "AI",
  });
  addCompletedSession(fullGate.key);

  const reviewOnly = create("Review only issue", {
    project: "WEB",
    status: "In review",
    assignee: "AI",
  });
  addCompletedSession(reviewOnly.key);

  const directIntegrate = create("Direct integrate issue", {
    project: "INF",
    status: "In review",
    assignee: "AI",
  });
  addCompletedSession(directIntegrate.key);

  const scheduler = new CronScheduler(db, { now: () => now, pollReviews: async () => {} });
  const job = tracker.createCronJob(
    { name: "Workspace integrate", schedule: "@every 60s", kind: "pr_integrate" },
    now.toISOString(),
  );

  // First sweep enqueues verify for KES, review for WEB, and integrate for INF.
  const first = await scheduler.runNow(tracker, job.id);
  assert.equal(first.status, "ok");
  assert.equal(first.summary, "Polled reviews; enqueued 1 verify run, 1 review run, 1 integrate run");
  const verifyRun = tracker.latestFactoryRun(fullGate.key);
  const webReviewRun = tracker.latestFactoryRun(reviewOnly.key);
  const infIntegrateRun = tracker.latestFactoryRun(directIntegrate.key);
  assert.equal(verifyRun?.stage, "verify");
  assert.equal(verifyRun?.status, "queued");
  assert.equal(webReviewRun?.stage, "review");
  assert.equal(webReviewRun?.status, "queued");
  assert.equal(infIntegrateRun?.stage, "integrate");
  assert.equal(infIntegrateRun?.status, "queued");

  // Once KES verify passes and WEB review passes, KES advances to review and WEB advances to integrate.
  assert.ok(verifyRun);
  assert.ok(webReviewRun);
  tracker.updateFactoryRun(verifyRun.id, { status: "passed", finishedAt: now.toISOString() });
  tracker.updateFactoryRun(webReviewRun.id, { status: "passed", finishedAt: now.toISOString() });

  const second = await scheduler.runNow(tracker, job.id);
  assert.equal(second.summary, "Polled reviews; enqueued 1 review run, 1 integrate run");
  const kesReviewRun = tracker.latestFactoryRun(fullGate.key);
  assert.equal(kesReviewRun?.stage, "review");
  assert.equal(tracker.latestFactoryRun(reviewOnly.key)?.stage, "integrate");

  // Once KES review passes, KES finally enqueues integrate.
  assert.ok(kesReviewRun);
  tracker.updateFactoryRun(kesReviewRun.id, { status: "passed", finishedAt: now.toISOString() });
  const third = await scheduler.runNow(tracker, job.id);
  assert.equal(third.summary, "Polled reviews; enqueued 1 integrate run");
  const kesIntegrateRun = tracker.latestFactoryRun(fullGate.key);
  assert.equal(kesIntegrateRun?.stage, "integrate");

  // A subsequent passed deconflict invalidates earlier verify and review passes.
  assert.ok(kesIntegrateRun);
  tracker.updateFactoryRun(kesIntegrateRun.id, { status: "passed", finishedAt: now.toISOString() });
  db.prepare(
    `INSERT INTO factory_runs(issueKey,stage,attempt,maxAttempts,status,createdAt,finishedAt)
     VALUES(?,'deconflict',1,3,'passed',?,?)`,
  ).run(fullGate.key, now.toISOString(), now.toISOString());

  const afterDeconflict = await scheduler.runNow(tracker, job.id);
  assert.equal(afterDeconflict.summary, "Polled reviews; enqueued 1 verify run");
  const verifyAfterDeconflict = tracker.latestFactoryRun(fullGate.key);
  assert.equal(verifyAfterDeconflict?.stage, "verify");

  assert.ok(verifyAfterDeconflict);
  tracker.updateFactoryRun(verifyAfterDeconflict.id, {
    status: "passed",
    finishedAt: now.toISOString(),
  });
  const reviewAfterDeconflict = await scheduler.runNow(tracker, job.id);
  assert.equal(reviewAfterDeconflict.summary, "Polled reviews; enqueued 1 review run");
  const reviewRun2 = tracker.latestFactoryRun(fullGate.key);
  assert.equal(reviewRun2?.stage, "review");

  assert.ok(reviewRun2);
  tracker.updateFactoryRun(reviewRun2.id, { status: "passed", finishedAt: now.toISOString() });
  const integrateAfterDeconflict = await scheduler.runNow(tracker, job.id);
  assert.equal(integrateAfterDeconflict.summary, "Polled reviews; enqueued 1 integrate run");
  assert.equal(tracker.latestFactoryRun(fullGate.key)?.stage, "integrate");
});
