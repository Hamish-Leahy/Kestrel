import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { openDatabase } from "../src/server/storage";
import { Tracker } from "../src/server/tracker";
import { openVault } from "../src/server/vault";
import {
  createIssue,
  type FactoryRun,
  factoryConfigInput,
  factoryLaneFor,
  factoryRunActionInput,
  type Issue,
} from "../src/shared/model";
import { addTeam, dropFactory } from "./team";

function setup(t: TestContext) {
  const db = openDatabase(":memory:");
  addTeam(db);
  t.after(() => db.close());
  const tracker = new Tracker(db, "team");
  tracker.clearExamples();
  const personal = new Tracker(db, "personal");
  personal.clearExamples();
  const create = (title: string, extra: object = {}) =>
    tracker.create(createIssue.parse({ title, project: "KES", ...extra }));
  return { db, tracker, personal, create };
}

function makeIssue(overrides: Partial<Issue> = {}): Issue {
  return {
    key: "KES-1",
    project: "KES",
    title: "Test issue",
    description: "",
    status: "Todo",
    priority: "None",
    assignee: "AI",
    reviewer: "You",
    labels: [],
    due: null,
    parent: null,
    blockedBy: null,
    version: 1,
    created: "2026-12-29T00:00:00.000Z",
    updated: "2026-12-29T00:00:00.000Z",
    archived: false,
    example: false,
    agent: null,
    comments: 0,
    source: null,
    modelOverride: null,
    sessionModel: null,
    sessionStatus: null,
    jobStatus: null,
    jobError: null,
    prStatus: null,
    prMessage: null,
    prNumber: null,
    prRepo: null,
    resolvingKey: null,
    ...overrides,
  };
}

function makeRun(overrides: Partial<FactoryRun> = {}): FactoryRun {
  return {
    id: 1,
    issueKey: "KES-1",
    stage: "implement",
    attempt: 1,
    maxAttempts: 3,
    status: "queued",
    provider: null,
    model: null,
    threadId: null,
    branch: null,
    worktreePath: null,
    baseSha: null,
    headSha: null,
    treeSha: null,
    leaseUntil: 0,
    nextRetryAt: null,
    costUsd: null,
    summary: null,
    error: null,
    createdAt: "2026-12-29T00:00:00.000Z",
    startedAt: null,
    finishedAt: null,
    ...overrides,
  };
}

test("v12 to v13 migration preserves populated issues, plans, sessions, and PRs with clean foreign keys", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "kestrel-v13-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const password = "a temporary database password";

  for (const [name, open] of [
    ["plain", (path: string) => openDatabase(path)],
    ["vault", (path: string, create = false) => openVault(path, password, create)],
  ] as const) {
    const path = join(dir, `${name}.sqlite`);
    const old = open(path, true);
    addTeam(old);
    const before = new Tracker(old, "team");
    const issue = before.create(
      createIssue.parse({
        project: "KES",
        title: "Existing tracked work",
        status: "In review",
        assignee: "AI",
        labels: ["Feature"],
      }),
    );
    before.comment({ key: issue.key, body: "Reviewed locally" });
    const plan = before.createPlan({ title: "Carry forward", project: "KES" });
    old
      .prepare(
        "INSERT INTO resolution_sessions(key,thread,status,branch,started) VALUES(?,'thr-1','completed','kestrel/kes-1',?)",
      )
      .run(issue.key, new Date().toISOString());
    old
      .prepare(
        "INSERT INTO pull_requests(key,repo,branch,number,sha,status,message) VALUES(?,'acme/repo','kestrel/kes-1',17,?,'Waiting','Checks running')",
      )
      .run(issue.key, "a".repeat(40));
    const expectedState = before.state();
    const expectedDetail = before.detail(issue.key);
    old.exec(`${dropFactory} PRAGMA user_version=12`);
    old.close();

    const migrated = open(path);
    try {
      assert.equal(migrated.prepare("PRAGMA user_version").get()?.user_version, 13);
      assert.deepEqual(migrated.prepare("PRAGMA foreign_key_check").all(), []);
      const after = new Tracker(migrated, "team");
      assert.deepEqual(after.state(), expectedState);
      assert.deepEqual(after.detail(issue.key), expectedDetail);
      assert.deepEqual(after.plan(plan.id), plan);

      // Verify schema constraints on the newly created v13 tables.
      assert.throws(() =>
        migrated
          .prepare(
            `INSERT INTO factories(id,workspace,project,mode,autonomy,maxConcurrency,providerPool,verifyCommand,maxAttempts,updated)
            VALUES('bad','team',NULL,'bogus','supervised',4,'[]','',3,'2026-12-29T00:00:00.000Z')`,
          )
          .run(),
      );
      assert.throws(() =>
        migrated
          .prepare(
            `INSERT INTO factories(id,workspace,project,mode,autonomy,maxConcurrency,providerPool,verifyCommand,maxAttempts,updated)
            VALUES('bad-json','team',NULL,'paused','supervised',4,'not-json','',3,'2026-12-29T00:00:00.000Z')`,
          )
          .run(),
      );
      after.saveFactory({ project: null, mode: "paused" });
      assert.throws(() =>
        migrated
          .prepare(
            `INSERT INTO factories(id,workspace,project,mode,autonomy,maxConcurrency,providerPool,verifyCommand,maxAttempts,updated)
            VALUES('dup-default','team',NULL,'paused','supervised',4,'["codex/gpt-6.3-astra"]','',3,'2026-12-29T00:00:00.000Z')`,
          )
          .run(),
      );
    } finally {
      migrated.close();
    }
  }
});

test("factory configs support workspace default fallback, project overrides, and mode transitions", (t) => {
  const { db, tracker, personal } = setup(t);

  db.prepare("UPDATE settings SET options=?").run(
    JSON.stringify({ defaultModel: "antigravity/gemini-4-neon" }),
  );
  const fallback = tracker.factoryConfig(null);
  assert.equal(fallback.workspace, "team");
  assert.equal(fallback.project, null);
  assert.equal(fallback.mode, "paused");
  assert.equal(fallback.autonomy, "supervised");
  assert.equal(fallback.maxConcurrency, 4);
  assert.equal(fallback.maxAttempts, 3);
  assert.equal(fallback.allowImportedAutoMerge, false);
  assert.deepEqual(fallback.providerPool, ["antigravity/gemini-4-neon"]);
  assert.deepEqual(tracker.factoryConfig("KES"), fallback);
  assert.deepEqual(tracker.factories(), []);

  const savedDefault = tracker.saveFactory({
    project: null,
    mode: "running",
    autonomy: "auto_pr",
    maxConcurrency: 6,
    providerPool: ["antigravity/gemini-4-neon", "codex/gpt-6.3-astra", "antigravity/gemini-4-neon"],
    verifyCommand: "npm test",
    reviewModel: "codex/gpt-6.3-astra",
    maxAttempts: 5,
    dailyBudgetUsd: 25,
    allowImportedAutoMerge: false,
  });
  assert.equal(savedDefault.id, "team:default");
  assert.deepEqual(savedDefault.providerPool, ["antigravity/gemini-4-neon", "codex/gpt-6.3-astra"]);
  assert.equal(savedDefault.dailyBudgetUsd, 25);
  assert.deepEqual(tracker.factoryConfig("KES"), savedDefault);

  const projectConfig = tracker.saveFactory({
    project: "kes",
    mode: "paused",
    autonomy: "auto_merge",
    maxConcurrency: 2,
    providerPool: ["antigravity/gemini-4-neon"],
    verifyCommand: "npm run check",
    maxAttempts: 4,
    allowImportedAutoMerge: true,
  });
  assert.equal(projectConfig.id, "team:KES");
  assert.equal(projectConfig.project, "KES");
  assert.equal(projectConfig.allowImportedAutoMerge, true);
  assert.deepEqual(tracker.factoryConfig("KES"), projectConfig);
  assert.deepEqual(tracker.factoryConfig("WEB"), savedDefault);
  assert.equal(tracker.factories().length, 2);
  assert.equal(personal.factories().length, 0);
  assert.throws(() => personal.saveFactory({ project: "KES" }), /Project not found/);

  const draining = tracker.setFactoryMode(null, "draining");
  assert.equal(draining.mode, "draining");
  assert.equal(draining.maxConcurrency, 6);
  assert.equal(draining.autonomy, "auto_pr");

  const webRunning = tracker.setFactoryMode("WEB", "running");
  assert.equal(webRunning.id, "team:WEB");
  assert.equal(webRunning.project, "WEB");
  assert.equal(webRunning.mode, "running");
  assert.equal(webRunning.maxConcurrency, 6);
  assert.equal(webRunning.verifyCommand, "npm test");

  const personalRunning = personal.setFactoryMode(null, "running");
  assert.equal(personalRunning.id, "personal:default");
  assert.equal(personalRunning.mode, "running");
  assert.equal(personalRunning.maxConcurrency, 4);

  assert.throws(() => factoryConfigInput.parse({ providerPool: ["unknown/model"] }));
  assert.throws(() => factoryConfigInput.parse({ maxConcurrency: 0 }));
  assert.throws(() => factoryConfigInput.parse({ extra: true }));
  assert.deepEqual(factoryRunActionInput.parse({ action: "move_lane", key: "kes-1", lane: "queue" }), {
    action: "move_lane",
    key: "KES-1",
    lane: "queue",
  });
});

test("enqueueFactoryRuns validates atomically, prevents duplicate active runs, and supports lease-guarded updates and cancel", (t) => {
  const { db, tracker, personal, create } = setup(t);
  tracker.saveFactory({ project: "KES", maxAttempts: 4 });

  const open = create("Implement worker pool", { assignee: "Unassigned" });
  const linked = create("Already has session", { assignee: "AI" });
  tracker.update({
    key: linked.key,
    version: linked.version,
    changes: { modelOverride: "codex/gpt-6.3-astra" },
  });
  const done = create("Done ticket", { status: "Done" });
  const canceled = create("Canceled ticket", { status: "Canceled" });
  const archived = create("Archived ticket");
  tracker.update({ key: archived.key, version: archived.version, changes: { archived: true } });

  db.prepare("INSERT INTO ai_jobs(key,status,created) VALUES(?,'Queued',?)").run(
    open.key,
    new Date().toISOString(),
  );
  db.prepare(
    "INSERT INTO resolution_sessions(key,thread,status,branch,started) VALUES(?,'thr-linked','running','kestrel/linked',?)",
  ).run(linked.key, new Date().toISOString());
  db.prepare(
    `INSERT INTO issues(key,project,title,description,status,priority,assignee,labels,example,created,updated)
    VALUES('KES-999','KES','Sample','','Todo','None','Unassigned','[]',1,'2026-12-29T00:00:00.000Z','2026-12-29T00:00:00.000Z')`,
  ).run();

  // Invalid keys reject the whole batch before mutating open issues.
  for (const badKey of [done.key, canceled.key, archived.key, "KES-999"]) {
    assert.throws(() => tracker.enqueueFactoryRuns({ keys: [open.key, badKey] }));
  }
  assert.throws(() => personal.enqueueFactoryRuns({ keys: [open.key] }), /not found/);
  assert.equal(tracker.get(open.key).assignee, "Unassigned");
  assert.equal(tracker.factoryRuns().length, 0);

  const [run1, run2] = tracker.enqueueFactoryRuns({
    keys: [open.key, linked.key, open.key],
    stage: "implement",
    modelOverride: "antigravity/gemini-4-neon",
  });
  assert.equal(run1.issueKey, open.key);
  assert.equal(run1.status, "queued");
  assert.equal(run1.maxAttempts, 4);
  assert.equal(run2.issueKey, linked.key);

  const updatedOpen = tracker.get(open.key);
  assert.equal(updatedOpen.assignee, "AI");
  assert.equal(updatedOpen.reviewer, tracker.settings().name);
  assert.equal(updatedOpen.modelOverride, "antigravity/gemini-4-neon");
  assert.equal(updatedOpen.jobStatus, null);
  assert.match(tracker.detail(open.key).events.at(-1)?.body ?? "", /Queued for factory/);

  // Existing linked session keeps its original modelOverride.
  assert.equal(tracker.get(linked.key).modelOverride, "codex/gpt-6.3-astra");

  // Re-enqueueing returns the existing active run without creating duplicates.
  const [dup] = tracker.enqueueFactoryRuns({ keys: [open.key], stage: "verify" });
  assert.equal(dup.id, run1.id);
  assert.equal(tracker.factoryRuns(open.key).length, 1);

  // Lease acquisition is exclusive and enforces optimistic lease guards on updates.
  const leased = tracker.leaseFactoryRun(run1.id, 30_000);
  assert.ok(leased);
  assert.equal(leased.status, "leased");
  assert.ok(leased.leaseUntil > Date.now());
  assert.equal(tracker.leaseFactoryRun(run1.id, 30_000), null);
  assert.equal(tracker.updateFactoryRun(run1.id, { status: "running" }, leased.leaseUntil - 1), null);
  const running = tracker.updateFactoryRun(
    run1.id,
    { status: "running", provider: "antigravity", model: "antigravity/gemini-4-neon", costUsd: 1.25 },
    leased.leaseUntil,
  );
  assert.ok(running);
  assert.equal(running.status, "running");
  assert.equal(running.costUsd, 1.25);

  // Future nextRetryAt blocks early lease until time passes.
  const retrying = tracker.updateFactoryRun(run2.id, {
    status: "retry_wait",
    leaseUntil: 0,
    nextRetryAt: "2099-01-01T00:00:00.000Z",
  });
  assert.ok(retrying);
  assert.equal(tracker.leaseFactoryRun(run2.id, 30_000), null);

  // Re-enqueueing a running or retry_wait issue still deduplicates.
  assert.deepEqual(
    tracker.enqueueFactoryRuns({ keys: [open.key, linked.key] }).map((r) => r.id),
    [run1.id, run2.id],
  );

  // Canceling active runs marks them canceled and allows a fresh enqueue.
  assert.equal(tracker.cancelActiveRuns(open.key, "Paused by operator"), 1);
  const afterCancel = tracker.latestFactoryRun(open.key);
  assert.equal(afterCancel?.status, "canceled");
  assert.equal(afterCancel?.error, "Paused by operator");
  assert.equal(afterCancel?.leaseUntil, 0);
  assert.ok(afterCancel?.finishedAt);
  assert.equal(tracker.cancelActiveRuns(open.key), 0);

  const [fresh] = tracker.enqueueFactoryRuns({ keys: [open.key], stage: "verify" });
  assert.notEqual(fresh.id, run1.id);
  assert.equal(fresh.stage, "verify");
  assert.equal(tracker.factoryRuns(open.key).length, 2);
});

test("cron_jobs CRUD and cron_runs UNIQUE(jobId, scheduledFor) deduplication work across workspaces", (t) => {
  const { db, tracker, personal } = setup(t);

  const wsJob = tracker.createCronJob(
    {
      project: null,
      name: "Dispatch sweep",
      schedule: "@every 60s",
      kind: "dispatch_sweep",
    },
    "2026-12-29T12:00:00.000Z",
  );
  const projJob = tracker.createCronJob(
    {
      project: "KES",
      name: "Nightly audit",
      schedule: "0 2 * * *",
      kind: "repo_audit",
      prompt: "Audit dependencies",
      modelOverride: "antigravity/gemini-4-neon",
      enabled: true,
    },
    "2026-12-30T02:00:00.000Z",
  );

  assert.equal(tracker.cronJobs().length, 2);
  assert.equal(personal.cronJobs().length, 0);
  assert.throws(
    () =>
      personal.createCronJob(
        { project: "KES", name: "Wrong space", schedule: "@every 60s", kind: "worktree_gc" },
        "2026-12-29T12:00:00.000Z",
      ),
    /Project not found/,
  );

  const patched = tracker.updateCronJob(
    { id: projJob.id, enabled: false, modelOverride: null, name: "Weekly audit" },
    "2027-01-01T02:00:00.000Z",
  );
  assert.equal(patched.name, "Weekly audit");
  assert.equal(patched.enabled, false);
  assert.equal(patched.modelOverride, null);
  assert.equal(patched.prompt, "Audit dependencies");
  assert.equal(patched.nextRunAt, "2027-01-01T02:00:00.000Z");

  // Idempotent cron run recording deduplicates identical (jobId, scheduledFor) slots.
  const firstRun = tracker.recordCronRun(wsJob.id, "2026-12-29T12:00:00.000Z", "running", "Started");
  assert.ok(firstRun);
  assert.equal(firstRun.status, "running");
  assert.equal(firstRun.finishedAt, null);
  assert.equal(
    tracker.recordCronRun(wsJob.id, "2026-12-29T12:00:00.000Z", "running", "Duplicate"),
    null,
  );

  // Raw SQL enforces UNIQUE(jobId, scheduledFor).
  assert.throws(() =>
    db
      .prepare(
        "INSERT INTO cron_runs(jobId,scheduledFor,status,summary,startedAt) VALUES(?,?,'ok','dup','2026-12-29T12:00:01.000Z')",
      )
      .run(wsJob.id, "2026-12-29T12:00:00.000Z"),
  );

  const finished = tracker.finishCronRun(
    firstRun.id,
    "ok",
    "Dispatched 2 runs",
    "2026-12-29T12:01:00.000Z",
  );
  assert.equal(finished.status, "ok");
  assert.equal(finished.summary, "Dispatched 2 runs");
  assert.ok(finished.finishedAt);

  const refreshed = tracker.cronJob(wsJob.id);
  assert.equal(refreshed.lastStatus, "ok");
  assert.equal(refreshed.lastError, null);
  assert.equal(refreshed.nextRunAt, "2026-12-29T12:01:00.000Z");
  assert.equal(tracker.cronRuns(wsJob.id).length, 1);
  assert.equal(personal.cronRuns().length, 0);

  assert.throws(() => personal.deleteCronJob(wsJob.id), /not found/);
  assert.deepEqual(tracker.deleteCronJob(wsJob.id), { ok: true });
  assert.equal(tracker.cronRuns(wsJob.id).length, 0);
  assert.equal(db.prepare("SELECT count(*) AS n FROM cron_runs WHERE jobId=?").get(wsJob.id)?.n, 0);
});

test("factoryLaneFor derives all 6 lanes according to precedence rules", () => {
  // shipped
  assert.equal(
    factoryLaneFor(makeIssue({ status: "Done" }), makeRun({ status: "failed" }), true),
    "shipped",
  );
  assert.equal(
    factoryLaneFor(makeIssue({ status: "In review", prStatus: "Merged" }), null, false),
    "shipped",
  );

  // needs_human (high-priority overrides)
  assert.equal(
    factoryLaneFor(makeIssue({ status: "In progress" }), makeRun({ status: "needs_human" }), false),
    "needs_human",
  );
  assert.equal(
    factoryLaneFor(
      makeIssue({ status: "In progress", sessionStatus: "Waiting for input" }),
      makeRun({ stage: "implement", status: "running" }),
      false,
    ),
    "needs_human",
  );
  assert.equal(
    factoryLaneFor(makeIssue({ status: "In review", prStatus: "Needs attention" }), null, false),
    "needs_human",
  );

  // merge_queue
  for (const prStatus of ["Publishing", "Waiting", "Resolving"] as const) {
    assert.equal(
      factoryLaneFor(makeIssue({ status: "In review", prStatus }), null, false),
      "merge_queue",
    );
  }
  for (const stage of ["integrate", "deconflict"] as const) {
    assert.equal(
      factoryLaneFor(makeIssue({ status: "In review" }), makeRun({ stage, status: "queued" }), false),
      "merge_queue",
    );
  }

  // verifying
  for (const stage of ["verify", "review"] as const) {
    for (const status of ["queued", "leased", "running", "retry_wait"] as const) {
      assert.equal(
        factoryLaneFor(makeIssue({ status: "In review" }), makeRun({ stage, status }), false),
        "verifying",
      );
    }
  }

  // implementing
  for (const status of ["leased", "running", "retry_wait"] as const) {
    assert.equal(
      factoryLaneFor(makeIssue({ status: "Todo" }), makeRun({ stage: "implement", status }), false),
      "implementing",
    );
  }
  for (const sessionStatus of ["running", "starting", "preparing", "queued"]) {
    assert.equal(
      factoryLaneFor(makeIssue({ status: "In progress", sessionStatus }), null, false),
      "implementing",
    );
  }

  // needs_human (lower-priority rules)
  assert.equal(factoryLaneFor(makeIssue({ status: "In review" }), null, false), "needs_human");
  assert.equal(
    factoryLaneFor(makeIssue({ status: "Todo" }), makeRun({ status: "failed" }), false),
    "needs_human",
  );
  assert.equal(factoryLaneFor(makeIssue({ status: "In progress" }), null, true), "needs_human");

  // queue
  assert.equal(factoryLaneFor(makeIssue({ status: "Todo" }), null, true), "queue");
  assert.equal(factoryLaneFor(makeIssue({ status: "Backlog" }), null, true), "queue");
  assert.equal(
    factoryLaneFor(
      makeIssue({ status: "Todo" }),
      makeRun({ stage: "implement", status: "queued" }),
      false,
    ),
    "queue",
  );
  assert.equal(
    factoryLaneFor(
      makeIssue({ status: "Todo" }),
      makeRun({ stage: "implement", status: "canceled" }),
      false,
    ),
    "queue",
  );
});

test("factorySnapshot computes cards, blocked state, and telemetry with overrides", (t) => {
  const { db, tracker, create } = setup(t);
  tracker.saveFactory({ project: null, mode: "paused", maxConcurrency: 4, dailyBudgetUsd: 50 });
  tracker.saveFactory({ project: "KES", mode: "running", maxConcurrency: 2 });
  tracker.saveFactory({ project: "WEB", mode: "running", maxConcurrency: 3 });

  const blocker = create("Blocker", { status: "Todo" });
  const blockedActive = create("Blocked in progress", {
    status: "In progress",
    blockedBy: blocker.key,
  });
  const unblockedDoneBlocker = create("Done blocker", { status: "Done" });
  const unblocked = create("Unblocked", {
    status: "In progress",
    blockedBy: unblockedDoneBlocker.key,
  });
  const shippedOld = create("Shipped yesterday", { status: "Done" });
  db.prepare("UPDATE issues SET updated='2020-01-01T00:00:00.000Z' WHERE key=?").run(shippedOld.key);
  const canceled = create("Canceled hidden", { status: "Canceled" });
  const archived = create("Archived hidden");
  tracker.update({ key: archived.key, version: archived.version, changes: { archived: true } });

  const [runBlocker, runUnblocked] = tracker.enqueueFactoryRuns({
    keys: [blocker.key, unblocked.key],
  });
  const leased = tracker.leaseFactoryRun(runUnblocked.id, 60_000);
  assert.ok(leased);
  tracker.updateFactoryRun(runUnblocked.id, { status: "running", costUsd: 3.5 }, leased.leaseUntil);
  tracker.updateFactoryRun(runBlocker.id, { costUsd: 1.5 });

  const snapshot = tracker.factorySnapshot({
    providers: [
      {
        provider: "antigravity",
        activeRuns: 1,
        cooldownUntil: null,
        usedPercent: 20,
        resetsAt: null,
        status: "healthy",
      },
    ],
  });

  assert.equal(snapshot.workspace, "team");
  assert.equal(snapshot.revision, tracker.settings().revision);
  const keys = snapshot.cards.map((c) => c.issue.key);
  assert.ok(!keys.includes(canceled.key));
  assert.ok(!keys.includes(archived.key));
  assert.equal(snapshot.cards.find((c) => c.issue.key === blockedActive.key)?.blocked, true);
  assert.equal(snapshot.cards.find((c) => c.issue.key === blockedActive.key)?.lane, "needs_human");
  assert.equal(snapshot.cards.find((c) => c.issue.key === unblocked.key)?.blocked, false);
  assert.equal(snapshot.cards.find((c) => c.issue.key === unblocked.key)?.lane, "implementing");
  assert.equal(snapshot.telemetry.activeRuns, 1);
  assert.equal(snapshot.telemetry.queuedRuns, 1);
  assert.equal(snapshot.telemetry.maxConcurrency, 5);
  assert.equal(snapshot.telemetry.shippedToday, 1);
  assert.equal(snapshot.telemetry.spendTodayUsd, 5);
  assert.equal(snapshot.telemetry.dailyBudgetUsd, 50);
  assert.equal(snapshot.telemetry.providers.length, 1);
});

test("project move, archive/restore, and delete keep factory and cron tables consistent", (t) => {
  const { db, tracker, personal, create } = setup(t);

  tracker.saveFactory({ project: null, mode: "paused" });
  tracker.saveFactory({ project: "KES", mode: "running", maxConcurrency: 3 });
  const wsCron = tracker.createCronJob(
    { project: null, name: "Workspace sweep", schedule: "@every 60s", kind: "dispatch_sweep" },
    "2026-12-29T12:00:00.000Z",
  );
  const kesCron = tracker.createCronJob(
    { project: "KES", name: "KES audit", schedule: "0 * * * *", kind: "repo_audit" },
    "2026-12-29T13:00:00.000Z",
  );
  tracker.recordCronRun(kesCron.id, "2026-12-29T12:00:00.000Z", "ok", "Clean");
  const issue = create("Move me");
  const [run] = tracker.enqueueFactoryRuns({ keys: [issue.key] });

  // Archive hides project-scoped factory config, runs, and crons; restore brings them back.
  tracker.projectAction("KES", "archive");
  assert.deepEqual(
    tracker.factories().map((f) => f.project),
    [null],
  );
  assert.equal(tracker.factoryRuns().length, 0);
  assert.deepEqual(
    tracker.cronJobs().map((c) => c.id),
    [wsCron.id],
  );
  assert.equal(tracker.cronRuns().length, 0);
  tracker.projectAction("KES", "restore");
  assert.equal(tracker.factories().length, 2);
  assert.equal(tracker.factoryRuns().length, 1);
  assert.equal(tracker.cronJobs().length, 2);
  assert.equal(tracker.cronRuns().length, 1);

  // Move migrates factory config id/workspace and cron_jobs workspace cleanly.
  tracker.projectAction("KES", "move", "personal");
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  assert.deepEqual(
    tracker.factories().map((f) => f.project),
    [null],
  );
  assert.equal(tracker.factoryRuns().length, 0);
  assert.deepEqual(
    tracker.cronJobs().map((c) => c.id),
    [wsCron.id],
  );
  assert.equal(tracker.cronRuns().length, 0);

  const movedConfig = personal.factoryConfig("KES");
  assert.equal(movedConfig.id, "personal:KES");
  assert.equal(movedConfig.workspace, "personal");
  assert.equal(movedConfig.mode, "running");
  assert.equal(personal.latestFactoryRun(issue.key)?.id, run.id);
  assert.equal(personal.cronJob(kesCron.id).workspace, "personal");
  assert.equal(personal.cronRuns(kesCron.id).length, 1);

  // Re-saving the moved project's factory config in the destination workspace succeeds.
  const resaved = personal.saveFactory({ project: "KES", mode: "draining", maxConcurrency: 5 });
  assert.equal(resaved.id, "personal:KES");
  assert.equal(resaved.mode, "draining");
  assert.equal(resaved.maxConcurrency, 5);

  // Deleting the project cascades project factory config, runs, cron jobs, and cron runs.
  personal.saveFactory({ project: null, mode: "paused" });
  const personalWsCron = personal.createCronJob(
    { project: null, name: "Personal sweep", schedule: "@every 60s", kind: "worktree_gc" },
    "2026-12-29T12:00:00.000Z",
  );
  personal.projectAction("KES", "delete");
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  assert.deepEqual(
    personal.factories().map((f) => f.project),
    [null],
  );
  assert.equal(personal.factoryRuns().length, 0);
  assert.deepEqual(
    personal.cronJobs().map((c) => c.id),
    [personalWsCron.id],
  );
  assert.equal(personal.cronRuns().length, 0);
  assert.equal(db.prepare("SELECT count(*) AS n FROM factory_runs").get()?.n, 0);
  assert.equal(db.prepare("SELECT count(*) AS n FROM cron_runs").get()?.n, 0);
});
