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
      assert.equal(migrated.prepare("PRAGMA user_version").get()?.user_version, 14);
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

  // Active factory_runs win over stale prStatus: "Needs attention"
  for (const stage of ["integrate", "deconflict"] as const) {
    for (const status of ["queued", "leased", "running", "retry_wait"] as const) {
      assert.equal(
        factoryLaneFor(
          makeIssue({ status: "In review", prStatus: "Needs attention" }),
          makeRun({ stage, status }),
          false,
        ),
        "merge_queue",
      );
    }
  }
  for (const stage of ["verify", "review"] as const) {
    for (const status of ["queued", "leased", "running", "retry_wait"] as const) {
      assert.equal(
        factoryLaneFor(
          makeIssue({ status: "In review", prStatus: "Needs attention" }),
          makeRun({ stage, status }),
          false,
        ),
        "verifying",
      );
    }
  }
  for (const status of ["leased", "running", "retry_wait"] as const) {
    assert.equal(
      factoryLaneFor(
        makeIssue({ status: "In review", prStatus: "Needs attention" }),
        makeRun({ stage: "implement", status }),
        false,
      ),
      "implementing",
    );
  }
  assert.equal(
    factoryLaneFor(
      makeIssue({ status: "In review", prStatus: "Needs attention" }),
      makeRun({ stage: "integrate", status: "canceled" }),
      false,
    ),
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
  for (const sessionStatus of ["running", "starting", "Starting", "Running", "preparing", "queued"]) {
    assert.equal(
      factoryLaneFor(makeIssue({ status: "In progress", sessionStatus }), null, false),
      "implementing",
    );
  }
  assert.equal(
    factoryLaneFor(makeIssue({ status: "Todo", sessionStatus: "Starting" }), null, false),
    "implementing",
  );

  // Non-factory legacy T3 failures map to needs_human only when no active factory_runs row exists.
  for (const sessionStatus of ["Failed", "Stopped", "Out of credits", "Rate limited"]) {
    assert.equal(
      factoryLaneFor(makeIssue({ status: "In progress", sessionStatus }), null, false),
      "needs_human",
    );
    assert.equal(
      factoryLaneFor(
        makeIssue({ status: "Todo", sessionStatus }),
        makeRun({ stage: "implement", status: "canceled" }),
        false,
      ),
      "needs_human",
    );
    assert.equal(
      factoryLaneFor(
        makeIssue({ status: "Todo", sessionStatus }),
        makeRun({ stage: "implement", status: "queued" }),
        false,
      ),
      "queue",
    );
  }
  assert.equal(
    factoryLaneFor(makeIssue({ status: "Todo", jobStatus: "Launch failed" }), null, false),
    "needs_human",
  );
  assert.equal(
    factoryLaneFor(
      makeIssue({ status: "Todo", jobStatus: "Launch failed" }),
      makeRun({ stage: "implement", status: "queued" }),
      false,
    ),
    "queue",
  );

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

test("claim skips active factory runs, applyChanges cancels them on reassign/archive/close, and schedule defers to configured factories", (t) => {
  const { tracker, personal, create } = setup(t);

  // Without any persisted factory config, assigning to AI still queues legacy ai_jobs.
  const legacyIssue = create("Legacy AI task", { assignee: "AI" });
  assert.equal(legacyIssue.jobStatus, "Queued");

  // Configure a KES-only factory row (even while paused): KES skips ai_jobs while WEB keeps legacy behavior.
  tracker.saveFactory({ project: "KES", mode: "paused", maxConcurrency: 2 });
  const kesCreated = create("Factory-managed KES task", { assignee: "AI" });
  const kesReassigned = create("Reassigned to AI later");
  tracker.update({
    key: kesReassigned.key,
    version: kesReassigned.version,
    changes: { assignee: "AI" },
  });
  const webLegacy = create("Unmanaged WEB task", { project: "WEB", assignee: "AI" });
  assert.equal(kesCreated.jobStatus, null);
  assert.equal(tracker.get(kesReassigned.key).jobStatus, null);
  assert.equal(webLegacy.jobStatus, "Queued");

  // Workspace-default factory row covers every project in this workspace without affecting other workspaces.
  tracker.saveFactory({ project: null, mode: "paused" });
  const webFactory = create("Workspace-factory WEB task", { project: "WEB", assignee: "AI" });
  const personalLegacy = personal.create(
    createIssue.parse({ project: "PER", title: "Personal legacy task", assignee: "AI" }),
  );
  assert.equal(webFactory.jobStatus, null);
  assert.equal(personalLegacy.jobStatus, "Queued");

  // Clear earlier AI Todo issues so claim() tests focus on factory_runs statuses.
  for (const key of [
    legacyIssue.key,
    kesCreated.key,
    kesReassigned.key,
    webLegacy.key,
    webFactory.key,
  ]) {
    const current = tracker.get(key);
    tracker.update({ key, version: current.version, changes: { status: "Canceled" } });
  }

  const queuedIssue = create("Queued run issue", { assignee: "AI", priority: "Urgent" });
  const leasedIssue = create("Leased run issue", { assignee: "AI", priority: "Urgent" });
  const runningIssue = create("Running run issue", { assignee: "AI", priority: "Urgent" });
  const retryIssue = create("Retry run issue", { assignee: "AI", priority: "Urgent" });
  const freeIssue = create("Unqueued AI issue", { assignee: "AI", priority: "Low" });

  const [queuedRun, leasedRun, runningRun, retryRun] = tracker.enqueueFactoryRuns({
    keys: [queuedIssue.key, leasedIssue.key, runningIssue.key, retryIssue.key],
  });
  const leased = tracker.leaseFactoryRun(leasedRun.id, 60_000);
  assert.ok(leased);
  const leasedRunning = tracker.leaseFactoryRun(runningRun.id, 60_000);
  assert.ok(leasedRunning);
  tracker.updateFactoryRun(runningRun.id, { status: "running" }, leasedRunning.leaseUntil);
  tracker.updateFactoryRun(retryRun.id, {
    status: "retry_wait",
    nextRetryAt: "2099-01-01T00:00:00.000Z",
  });

  // claim() skips all four active factory_runs states and picks the free issue instead.
  assert.equal(tracker.claim()?.issue.key, freeIssue.key);
  assert.equal(tracker.claim(), null);

  // Moving to In review keeps active factory runs alive.
  const reviewLatest = tracker.get(queuedIssue.key);
  tracker.update({
    key: queuedIssue.key,
    version: reviewLatest.version,
    changes: { status: "In review" },
  });
  assert.equal(tracker.latestFactoryRun(queuedIssue.key)?.id, queuedRun.id);
  assert.equal(tracker.latestFactoryRun(queuedIssue.key)?.status, "queued");

  // Reassigning away from AI, archiving, and closing cancel active factory runs cleanly.
  const toReassign = tracker.get(queuedIssue.key);
  tracker.update({
    key: queuedIssue.key,
    version: toReassign.version,
    changes: { assignee: "Me" },
  });
  const canceledReassigned = tracker.latestFactoryRun(queuedIssue.key);
  assert.equal(canceledReassigned?.status, "canceled");
  assert.equal(canceledReassigned?.leaseUntil, 0);
  assert.equal(canceledReassigned?.nextRetryAt, null);
  assert.ok(canceledReassigned?.finishedAt);
  assert.equal(canceledReassigned?.error, "Issue reassigned or closed");

  const toArchive = tracker.get(leasedIssue.key);
  tracker.update({
    key: leasedIssue.key,
    version: toArchive.version,
    changes: { archived: true },
  });
  const canceledArchived = tracker.latestFactoryRun(leasedIssue.key);
  assert.equal(canceledArchived?.status, "canceled");
  assert.equal(canceledArchived?.leaseUntil, 0);
  assert.equal(canceledArchived?.error, "Issue reassigned or closed");

  const toClose = tracker.get(runningIssue.key);
  tracker.update({
    key: runningIssue.key,
    version: toClose.version,
    changes: { status: "Done" },
  });
  const canceledClosed = tracker.latestFactoryRun(runningIssue.key);
  assert.equal(canceledClosed?.status, "canceled");
  assert.equal(canceledClosed?.leaseUntil, 0);
  assert.equal(canceledClosed?.error, "Issue reassigned or closed");

  const toCancel = tracker.get(retryIssue.key);
  tracker.update({
    key: retryIssue.key,
    version: toCancel.version,
    changes: { status: "Canceled" },
  });
  const canceledRetry = tracker.latestFactoryRun(retryIssue.key);
  assert.equal(canceledRetry?.status, "canceled");
  assert.equal(canceledRetry?.nextRetryAt, null);
  assert.equal(canceledRetry?.error, "Issue reassigned or closed");

  // Once a run is terminal (canceled), claim() can claim an open AI Todo issue again.
  const reopened = tracker.get(queuedIssue.key);
  tracker.update({
    key: queuedIssue.key,
    version: reopened.version,
    changes: { assignee: "AI", status: "Todo" },
  });
  assert.equal(tracker.claim()?.issue.key, queuedIssue.key);
});

test("factorySnapshot scopes SQL aggregates and limits to a project without 200-row truncation", (t) => {
  const { db, tracker, create } = setup(t);
  tracker.saveFactory({ project: null, mode: "paused", maxConcurrency: 4, dailyBudgetUsd: 50 });
  tracker.saveFactory({ project: "KES", mode: "running", maxConcurrency: 2, dailyBudgetUsd: 12 });
  tracker.saveFactory({ project: "WEB", mode: "running", maxConcurrency: 3 });

  const webBlocker = create("WEB blocker", { project: "WEB", status: "Todo" });
  const kesBlocked = create("KES blocked by WEB", {
    project: "KES",
    status: "In progress",
    blockedBy: webBlocker.key,
  });
  const kesActive = create("KES running", { project: "KES", status: "Todo" });
  const kesQueued = create("KES queued", { project: "KES", status: "Todo" });
  const kesDone = create("KES shipped today", { project: "KES", status: "Done" });
  const webDone = create("WEB shipped today", { project: "WEB", status: "Done" });
  const webBulk = create("WEB high-volume runs", { project: "WEB", status: "Todo" });

  const [kesActiveRun, kesQueuedRun] = tracker.enqueueFactoryRuns({
    keys: [kesActive.key, kesQueued.key],
  });
  const kesLeased = tracker.leaseFactoryRun(kesActiveRun.id, 60_000);
  assert.ok(kesLeased);
  tracker.updateFactoryRun(kesActiveRun.id, { status: "running", costUsd: 2.25 }, kesLeased.leaseUntil);
  tracker.updateFactoryRun(kesQueuedRun.id, { costUsd: 0.75 });

  // Insert 210 newer WEB factory_runs so KES runs are pushed past any 200-row workspace window.
  const now = new Date().toISOString();
  const insertRun = db.prepare(
    `INSERT INTO factory_runs(issueKey,stage,attempt,maxAttempts,status,costUsd,createdAt,finishedAt)
    VALUES(?,'implement',1,3,'passed',1.0,?,?)`,
  );
  for (let i = 0; i < 210; i++) {
    insertRun.run(webBulk.key, now, now);
  }
  const [webQueuedRun] = tracker.enqueueFactoryRuns({ keys: [webBulk.key] });
  assert.ok(webQueuedRun);

  const wsCron = tracker.createCronJob(
    { project: null, name: "Workspace sweep", schedule: "@every 5m", kind: "dispatch_sweep" },
    "2026-12-29T12:05:00.000Z",
  );
  const kesCron = tracker.createCronJob(
    { project: "KES", name: "KES audit", schedule: "0 * * * *", kind: "repo_audit" },
    "2026-12-29T13:00:00.000Z",
  );
  const webCron = tracker.createCronJob(
    { project: "WEB", name: "WEB noisy audit", schedule: "@every 1m", kind: "repo_audit" },
    "2026-12-29T12:01:00.000Z",
  );
  const wsCronRun = tracker.recordCronRun(wsCron.id, "2026-12-29T12:00:00.000Z", "ok", "WS ok");
  const kesCronRun = tracker.recordCronRun(kesCron.id, "2026-12-29T12:00:00.000Z", "ok", "KES ok");
  assert.ok(wsCronRun && kesCronRun);
  for (let i = 0; i < 55; i++) {
    const slot = new Date(Date.UTC(2026, 11, 29, 12, i, 0)).toISOString();
    tracker.recordCronRun(webCron.id, slot, "ok", `WEB run ${i}`);
  }

  const kesSnapshot = tracker.factorySnapshot(undefined, "kes");
  assert.deepEqual(
    kesSnapshot.configs.map((c) => c.project),
    [null, "KES"],
  );
  assert.deepEqual(
    kesSnapshot.cards.map((c) => c.issue.key).sort(),
    [kesActive.key, kesBlocked.key, kesDone.key, kesQueued.key].sort(),
  );
  assert.equal(kesSnapshot.cards.find((c) => c.issue.key === kesBlocked.key)?.blocked, true);
  assert.deepEqual(
    kesSnapshot.runs.map((r) => r.id).sort((a, b) => a - b),
    [kesActiveRun.id, kesQueuedRun.id].sort((a, b) => a - b),
  );
  assert.deepEqual(
    kesSnapshot.crons.map((c) => c.id),
    [wsCron.id, kesCron.id],
  );
  assert.deepEqual(
    kesSnapshot.cronRuns.map((r) => r.id).sort((a, b) => a - b),
    [wsCronRun.id, kesCronRun.id].sort((a, b) => a - b),
  );
  assert.equal(kesSnapshot.telemetry.activeRuns, 1);
  assert.equal(kesSnapshot.telemetry.queuedRuns, 1);
  assert.equal(kesSnapshot.telemetry.spendTodayUsd, 3);
  assert.equal(kesSnapshot.telemetry.shippedToday, 1);
  assert.equal(kesSnapshot.telemetry.maxConcurrency, 2);
  assert.equal(kesSnapshot.telemetry.dailyBudgetUsd, 12);

  // Project without override inherits workspace default concurrency and daily budget.
  const infSnapshot = tracker.factorySnapshot(undefined, "INF");
  assert.deepEqual(
    infSnapshot.configs.map((c) => c.project),
    [null],
  );
  assert.equal(infSnapshot.telemetry.maxConcurrency, 4);
  assert.equal(infSnapshot.telemetry.dailyBudgetUsd, 50);
  assert.equal(infSnapshot.telemetry.activeRuns, 0);
  assert.equal(infSnapshot.telemetry.queuedRuns, 0);
  assert.equal(infSnapshot.telemetry.spendTodayUsd, 0);
  assert.equal(infSnapshot.telemetry.shippedToday, 0);

  // Workspace-wide snapshot still aggregates both projects.
  const fullSnapshot = tracker.factorySnapshot();
  assert.equal(fullSnapshot.telemetry.shippedToday, 2);
  assert.equal(fullSnapshot.telemetry.spendTodayUsd, 213);
  assert.equal(fullSnapshot.telemetry.maxConcurrency, 5);
  assert.ok(fullSnapshot.cards.some((c) => c.issue.key === webDone.key));

  assert.throws(() => tracker.factorySnapshot(undefined, "PER"), /Project not found/);
});

test("updateCronJob recomputes stale nextRunAt only when re-enabling from disabled", (t) => {
  const { tracker } = setup(t);

  const staleDisabled = tracker.createCronJob(
    {
      project: "KES",
      name: "Paused daily audit",
      schedule: "0 2 * * *",
      kind: "repo_audit",
      enabled: false,
    },
    "2020-01-01T02:00:00.000Z",
  );
  const beforeEnable = Date.now();
  const reenabled = tracker.updateCronJob({ id: staleDisabled.id, enabled: true });
  const afterEnable = Date.now();
  assert.equal(reenabled.enabled, true);
  assert.ok(Date.parse(reenabled.nextRunAt) > beforeEnable);
  assert.ok(Date.parse(reenabled.nextRunAt) <= afterEnable + 86_400_000);
  assert.equal(new Date(reenabled.nextRunAt).getUTCHours(), 2);
  assert.equal(new Date(reenabled.nextRunAt).getUTCMinutes(), 0);

  // Re-enabling a job whose nextRunAt is still in the future preserves that slot.
  const futureDisabled = tracker.createCronJob(
    {
      project: "KES",
      name: "Future audit",
      schedule: "0 2 * * *",
      kind: "repo_audit",
      enabled: false,
    },
    "2099-01-01T02:00:00.000Z",
  );
  const reenabledFuture = tracker.updateCronJob({ id: futureDisabled.id, enabled: true });
  assert.equal(reenabledFuture.nextRunAt, "2099-01-01T02:00:00.000Z");

  // Editing an already-enabled due job does not push out its due nextRunAt.
  const dueEnabled = tracker.createCronJob(
    {
      project: "KES",
      name: "Already due",
      schedule: "0 2 * * *",
      kind: "repo_audit",
      enabled: true,
    },
    "2020-01-01T02:00:00.000Z",
  );
  const renamedDue = tracker.updateCronJob({ id: dueEnabled.id, name: "Still due" });
  assert.equal(renamedDue.nextRunAt, "2020-01-01T02:00:00.000Z");
});
