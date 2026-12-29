import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { mcpServer } from "../src/server/mcp-tools";
import { openDatabase } from "../src/server/storage";
import { Tracker } from "../src/server/tracker";
import {
  type CronJob,
  type CronRun,
  createIssue,
  type FactoryConfig,
  type FactoryRun,
  type FactorySnapshot,
} from "../src/shared/model";
import { addTeam } from "./team";

async function setup(t: TestContext) {
  const db = openDatabase(":memory:");
  addTeam(db);
  const tracker = new Tracker(db, "team");
  tracker.clearExamples();
  const personal = new Tracker(db, "personal");
  personal.clearExamples();
  const server = mcpServer(db);
  const client = new Client({ name: "factory-mcp-test", version: "1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  t.after(async () => {
    await client.close();
    await server.close();
    db.close();
  });

  const setAiWrites = (on: boolean) =>
    db.prepare("UPDATE settings SET options=json_set(options,'$.aiWrites',json(?))").run(String(on));

  async function call<T>(name: string, args: Record<string, unknown>) {
    const response = await client.callTool({ name, arguments: args });
    const text = (response.content as { text: string }[])[0]?.text ?? "";
    return {
      isError: Boolean(response.isError),
      error: response.isError ? text : undefined,
      data: response.structuredContent as T | undefined,
    };
  }

  return { db, tracker, personal, client, setAiWrites, call };
}

test("registers factory and cron MCP tools with expected annotations", async (t) => {
  const { client } = await setup(t);
  const { tools } = await client.listTools();
  const byName = new Map(tools.map((tool) => [tool.name, tool]));

  const statusTool = byName.get("factory_status");
  assert.ok(statusTool);
  assert.equal(statusTool.annotations?.readOnlyHint, true);
  assert.equal(statusTool.annotations?.openWorldHint, false);

  const enqueueTool = byName.get("enqueue_factory");
  assert.ok(enqueueTool);
  assert.equal(enqueueTool.annotations?.readOnlyHint, false);
  assert.equal(enqueueTool.annotations?.destructiveHint, false);

  const modeTool = byName.get("set_factory_mode");
  assert.ok(modeTool);
  assert.equal(modeTool.annotations?.readOnlyHint, false);
  assert.equal(modeTool.annotations?.destructiveHint, true);

  const cronTool = byName.get("manage_cron_job");
  assert.ok(cronTool);
  assert.equal(cronTool.annotations?.readOnlyHint, false);
  assert.equal(cronTool.annotations?.destructiveHint, true);

  assert.equal(byName.has("save_factory"), false);
});

test("factory_status returns workspace-scoped snapshot with optional project filter even when aiWrites is disabled", async (t) => {
  const { tracker, personal, setAiWrites, call } = await setup(t);
  tracker.saveFactory({ project: null, mode: "paused", maxConcurrency: 4, dailyBudgetUsd: 30 });
  tracker.saveFactory({ project: "KES", mode: "running", maxConcurrency: 2 });
  tracker.saveFactory({ project: "WEB", mode: "draining", maxConcurrency: 3 });
  personal.saveFactory({ project: null, mode: "running", maxConcurrency: 5 });

  const kesIssue = tracker.create(createIssue.parse({ project: "KES", title: "KES work" }));
  const webIssue = tracker.create(createIssue.parse({ project: "WEB", title: "WEB work" }));
  const perIssue = personal.create(createIssue.parse({ project: "PER", title: "Personal work" }));

  const [kesRun] = tracker.enqueueFactoryRuns({ keys: [kesIssue.key] });
  const [webRun] = tracker.enqueueFactoryRuns({ keys: [webIssue.key] });
  personal.enqueueFactoryRuns({ keys: [perIssue.key] });

  const wsCron = tracker.createCronJob(
    { project: null, name: "Workspace sweep", schedule: "@every 5m", kind: "dispatch_sweep" },
    "2026-12-29T12:05:00.000Z",
  );
  const kesCron = tracker.createCronJob(
    { project: "KES", name: "KES audit", schedule: "0 * * * *", kind: "repo_audit" },
    "2026-12-29T13:00:00.000Z",
  );
  const webCron = tracker.createCronJob(
    { project: "WEB", name: "WEB audit", schedule: "0 2 * * *", kind: "repo_audit" },
    "2026-12-30T02:00:00.000Z",
  );
  personal.createCronJob(
    { project: null, name: "Personal sweep", schedule: "@every 10m", kind: "worktree_gc" },
    "2026-12-29T12:10:00.000Z",
  );
  tracker.recordCronRun(wsCron.id, "2026-12-29T12:00:00.000Z", "ok", "Workspace ran");
  tracker.recordCronRun(kesCron.id, "2026-12-29T12:00:00.000Z", "ok", "KES ran");
  tracker.recordCronRun(webCron.id, "2026-12-29T12:00:00.000Z", "ok", "WEB ran");

  setAiWrites(false);

  const full = await call<{ snapshot: FactorySnapshot }>("factory_status", { workspace: "team" });
  assert.equal(full.isError, false);
  const snap = full.data?.snapshot;
  assert.ok(snap);
  assert.equal(snap.workspace, "team");
  assert.deepEqual(
    snap.configs.map((c) => c.project),
    [null, "KES", "WEB"],
  );
  assert.deepEqual(snap.cards.map((c) => c.issue.key).sort(), [kesIssue.key, webIssue.key].sort());
  assert.deepEqual(
    snap.runs.map((r) => r.id).sort((a, b) => a - b),
    [kesRun.id, webRun.id].sort((a, b) => a - b),
  );
  assert.deepEqual(
    snap.crons.map((c) => c.id),
    [wsCron.id, kesCron.id, webCron.id],
  );
  assert.equal(snap.telemetry.queuedRuns, 2);
  assert.equal(snap.telemetry.dailyBudgetUsd, 30);

  const filtered = await call<{ snapshot: FactorySnapshot }>("factory_status", {
    workspace: "team",
    project: "kes",
  });
  assert.equal(filtered.isError, false);
  const kesSnap = filtered.data?.snapshot;
  assert.ok(kesSnap);
  assert.equal(kesSnap.workspace, "team");
  assert.deepEqual(
    kesSnap.configs.map((c) => c.project),
    [null, "KES"],
  );
  assert.deepEqual(
    kesSnap.cards.map((c) => c.issue.key),
    [kesIssue.key],
  );
  assert.deepEqual(
    kesSnap.runs.map((r) => r.id),
    [kesRun.id],
  );
  assert.deepEqual(
    kesSnap.crons.map((c) => c.id),
    [wsCron.id, kesCron.id],
  );
  assert.deepEqual(
    kesSnap.cronRuns.map((r) => r.jobId).sort((a, b) => a - b),
    [wsCron.id, kesCron.id].sort((a, b) => a - b),
  );
  assert.equal(kesSnap.telemetry.dailyBudgetUsd, 30);

  const wrongProject = await call("factory_status", { workspace: "team", project: "PER" });
  assert.equal(wrongProject.isError, true);
  assert.match(wrongProject.error ?? "", /Project not found/);

  const wrongSpace = await call("factory_status", { workspace: "ghost" });
  assert.equal(wrongSpace.isError, true);
  assert.match(wrongSpace.error ?? "", /Workspace not found/);
});

test("enqueue_factory enqueues open issues, deduplicates active runs, and enforces aiWrites and issue state", async (t) => {
  const { db, tracker, personal, setAiWrites, call } = await setup(t);
  const open = tracker.create(createIssue.parse({ project: "KES", title: "Ready work" }));
  const second = tracker.create(createIssue.parse({ project: "WEB", title: "Second work" }));
  const done = tracker.create(createIssue.parse({ project: "KES", title: "Done work", status: "Done" }));
  const canceled = tracker.create(
    createIssue.parse({ project: "KES", title: "Canceled work", status: "Canceled" }),
  );
  const archived = tracker.create(createIssue.parse({ project: "KES", title: "Archived work" }));
  tracker.update({ key: archived.key, version: archived.version, changes: { archived: true } });
  const otherSpace = personal.create(createIssue.parse({ project: "PER", title: "Personal issue" }));
  db.prepare(
    `INSERT INTO issues(key,project,title,description,status,priority,assignee,labels,example,created,updated)
    VALUES('KES-999','KES','Sample','','Todo','None','Unassigned','[]',1,'2026-12-29T00:00:00.000Z','2026-12-29T00:00:00.000Z')`,
  ).run();

  setAiWrites(false);
  const denied = await call("enqueue_factory", { workspace: "team", keys: [open.key] });
  assert.equal(denied.isError, true);
  assert.equal(denied.error, "MCP writes are disabled in Settings");
  assert.equal(tracker.factoryRuns().length, 0);

  setAiWrites(true);
  for (const badKey of [done.key, canceled.key, archived.key, "KES-999", otherSpace.key]) {
    const failed = await call("enqueue_factory", { workspace: "team", keys: [open.key, badKey] });
    assert.equal(failed.isError, true, `expected ${badKey} to fail`);
  }
  assert.equal(tracker.factoryRuns().length, 0);
  assert.equal(tracker.get(open.key).assignee, "Unassigned");

  const first = await call<{ runs: FactoryRun[] }>("enqueue_factory", {
    workspace: "team",
    keys: [open.key, second.key, open.key],
    modelOverride: "antigravity/gemini-4-neon",
  });
  assert.equal(first.isError, false);
  assert.equal(first.data?.runs.length, 2);
  const [run1, run2] = first.data?.runs ?? [];
  assert.equal(run1.issueKey, open.key);
  assert.equal(run1.stage, "implement");
  assert.equal(run1.status, "queued");
  assert.equal(run2.issueKey, second.key);
  assert.equal(tracker.get(open.key).assignee, "AI");
  assert.equal(tracker.get(open.key).modelOverride, "antigravity/gemini-4-neon");
  assert.equal(tracker.detail(open.key).events.at(-1)?.actor, "AI · factory-mcp-test");

  const dup = await call<{ runs: FactoryRun[] }>("enqueue_factory", {
    workspace: "team",
    keys: [open.key],
    stage: "verify",
  });
  assert.equal(dup.isError, false);
  assert.equal(dup.data?.runs.length, 1);
  assert.equal(dup.data?.runs[0].id, run1.id);
  assert.equal(tracker.factoryRuns(open.key).length, 1);
});

test("set_factory_mode transitions modes, respects aiWrites, and cannot enable allowImportedAutoMerge", async (t) => {
  const { tracker, setAiWrites, call } = await setup(t);
  tracker.saveFactory({ project: null, mode: "paused", maxConcurrency: 6, verifyCommand: "npm test" });

  setAiWrites(false);
  const denied = await call("set_factory_mode", { workspace: "team", mode: "running" });
  assert.equal(denied.isError, true);
  assert.equal(denied.error, "MCP writes are disabled in Settings");
  assert.equal(tracker.factoryConfig(null).mode, "paused");

  setAiWrites(true);
  for (const mode of ["running", "draining", "paused"] as const) {
    const res = await call<{ config: FactoryConfig }>("set_factory_mode", {
      workspace: "team",
      mode,
    });
    assert.equal(res.isError, false);
    assert.equal(res.data?.config.mode, mode);
    assert.equal(res.data?.config.project, null);
    assert.equal(res.data?.config.maxConcurrency, 6);
    assert.equal(res.data?.config.verifyCommand, "npm test");
    assert.equal(res.data?.config.allowImportedAutoMerge, false);
  }

  // Attempting to pass allowImportedAutoMerge through MCP must never turn it on.
  const projectMode = await call<{ config: FactoryConfig }>("set_factory_mode", {
    workspace: "team",
    project: "kes",
    mode: "running",
    allowImportedAutoMerge: true,
  });
  assert.equal(projectMode.isError, false);
  assert.equal(projectMode.data?.config.project, "KES");
  assert.equal(projectMode.data?.config.mode, "running");
  assert.equal(projectMode.data?.config.allowImportedAutoMerge, false);
  assert.equal(tracker.factoryConfig("KES").allowImportedAutoMerge, false);

  const wrongProject = await call("set_factory_mode", {
    workspace: "team",
    project: "PER",
    mode: "running",
  });
  assert.equal(wrongProject.isError, true);
  assert.match(wrongProject.error ?? "", /Project not found/);
});

test("manage_cron_job creates, validates schedules, updates, lists with aiWrites off, and deletes", async (t) => {
  const { tracker, personal, setAiWrites, call } = await setup(t);

  const beforeCreate = Date.now();
  const fiveField = await call<{ cron: CronJob }>("manage_cron_job", {
    workspace: "team",
    action: "create",
    job: {
      project: "kes",
      name: "Hourly audit",
      schedule: "0 * * * *",
      kind: "repo_audit",
      prompt: "Check build health",
    },
  });
  const afterCreate = Date.now();
  assert.equal(fiveField.isError, false);
  const cron1 = fiveField.data?.cron;
  assert.ok(cron1);
  assert.equal(cron1.project, "KES");
  assert.equal(cron1.schedule, "0 * * * *");
  assert.equal(cron1.enabled, true);
  const nextHourly = new Date(cron1.nextRunAt);
  assert.equal(nextHourly.getUTCMinutes(), 0);
  assert.equal(nextHourly.getUTCSeconds(), 0);
  assert.equal(nextHourly.getUTCMilliseconds(), 0);
  assert.ok(nextHourly.getTime() > beforeCreate);
  assert.ok(nextHourly.getTime() <= afterCreate + 3_600_000);

  const beforeInterval = Date.now();
  const interval = await call<{ cron: CronJob }>("manage_cron_job", {
    workspace: "team",
    action: "create",
    job: {
      name: "Frequent sweep",
      schedule: "@every 5m",
      kind: "dispatch_sweep",
    },
  });
  const afterInterval = Date.now();
  assert.equal(interval.isError, false);
  const cron2 = interval.data?.cron;
  assert.ok(cron2);
  assert.equal(cron2.project, null);
  assert.equal(cron2.schedule, "@every 5m");
  const nextFiveMin = Date.parse(cron2.nextRunAt);
  assert.equal(nextFiveMin % 300_000, 0);
  assert.ok(nextFiveMin > beforeInterval);
  assert.ok(nextFiveMin <= afterInterval + 300_000);

  for (const badSchedule of ["not a cron", "* * *", "@every 5s", "60 * * * *", "0 0 31 2 *"]) {
    const bad = await call("manage_cron_job", {
      workspace: "team",
      action: "create",
      job: { name: "Bad", schedule: badSchedule, kind: "worktree_gc" },
    });
    assert.equal(bad.isError, true, `expected ${badSchedule} to fail`);
    assert.notEqual(bad.error, "Local operation failed. Inspect the Kestrel database and retry.");
  }
  assert.equal(tracker.cronJobs().length, 2);

  assert.equal((await call("manage_cron_job", { workspace: "team", action: "create" })).isError, true);
  assert.equal((await call("manage_cron_job", { workspace: "team", action: "update" })).isError, true);
  assert.equal((await call("manage_cron_job", { workspace: "team", action: "delete" })).isError, true);

  const renamed = await call<{ cron: CronJob }>("manage_cron_job", {
    workspace: "team",
    action: "update",
    patch: { id: cron1.id, name: "Renamed audit", enabled: false },
  });
  assert.equal(renamed.isError, false);
  assert.equal(renamed.data?.cron.name, "Renamed audit");
  assert.equal(renamed.data?.cron.enabled, false);
  assert.equal(renamed.data?.cron.nextRunAt, cron1.nextRunAt);

  const badUpdate = await call("manage_cron_job", {
    workspace: "team",
    action: "update",
    patch: { id: cron1.id, schedule: "@every 1s" },
  });
  assert.equal(badUpdate.isError, true);
  assert.equal(tracker.cronJob(cron1.id).schedule, "0 * * * *");

  const mismatchedId = await call("manage_cron_job", {
    workspace: "team",
    action: "update",
    id: cron2.id,
    patch: { id: cron1.id, name: "Should fail" },
  });
  assert.equal(mismatchedId.isError, true);
  assert.equal(tracker.cronJob(cron1.id).name, "Renamed audit");

  const beforeReschedule = Date.now();
  const rescheduled = await call<{ cron: CronJob }>("manage_cron_job", {
    workspace: "team",
    action: "update",
    patch: { id: cron1.id, schedule: "30 14 * * *", enabled: true },
  });
  const afterReschedule = Date.now();
  assert.equal(rescheduled.isError, false);
  assert.equal(rescheduled.data?.cron.schedule, "30 14 * * *");
  assert.equal(rescheduled.data?.cron.enabled, true);
  assert.notEqual(rescheduled.data?.cron.nextRunAt, cron1.nextRunAt);
  const nextDaily = new Date(rescheduled.data?.cron.nextRunAt ?? "");
  assert.equal(nextDaily.getUTCHours(), 14);
  assert.equal(nextDaily.getUTCMinutes(), 30);
  assert.equal(nextDaily.getUTCSeconds(), 0);
  assert.ok(nextDaily.getTime() > beforeReschedule);
  assert.ok(nextDaily.getTime() <= afterReschedule + 86_400_000);

  const personalJob = personal.createCronJob(
    { name: "Personal job", schedule: "@hourly", kind: "worktree_gc" },
    "2026-12-29T14:00:00.000Z",
  );
  personal.recordCronRun(personalJob.id, "2026-12-29T13:00:00.000Z", "ok", "Personal run");
  for (let i = 0; i < 30; i++) {
    tracker.recordCronRun(
      cron2.id,
      `2026-12-29T12:${String(i).padStart(2, "0")}:00.000Z`,
      "ok",
      `Run ${i}`,
    );
  }

  setAiWrites(false);
  const listed = await call<{ crons: CronJob[]; recentRuns: CronRun[] }>("manage_cron_job", {
    workspace: "team",
    action: "list",
  });
  assert.equal(listed.isError, false);
  assert.deepEqual(
    listed.data?.crons.map((c) => c.id),
    [cron1.id, cron2.id],
  );
  assert.equal(listed.data?.recentRuns.length, 25);
  assert.ok(listed.data?.recentRuns.every((r) => r.jobId === cron2.id));

  const missingSpaceList = await call("manage_cron_job", { workspace: "ghost", action: "list" });
  assert.equal(missingSpaceList.isError, true);
  assert.match(missingSpaceList.error ?? "", /Workspace not found/);

  for (const args of [
    {
      workspace: "team",
      action: "create",
      job: { name: "Blocked", schedule: "@every 5m", kind: "worktree_gc" },
    },
    { workspace: "team", action: "update", patch: { id: cron1.id, enabled: false } },
    { workspace: "team", action: "delete", id: cron1.id },
  ]) {
    const blocked = await call("manage_cron_job", args);
    assert.equal(blocked.isError, true);
    assert.equal(blocked.error, "MCP writes are disabled in Settings");
  }

  setAiWrites(true);
  const crossUpdate = await call("manage_cron_job", {
    workspace: "team",
    action: "update",
    patch: { id: personalJob.id, enabled: false },
  });
  assert.equal(crossUpdate.isError, true);
  assert.match(crossUpdate.error ?? "", /not found/);

  const crossDelete = await call("manage_cron_job", {
    workspace: "team",
    action: "delete",
    id: personalJob.id,
  });
  assert.equal(crossDelete.isError, true);
  assert.match(crossDelete.error ?? "", /not found/);

  const deleted = await call<{ ok: true }>("manage_cron_job", {
    workspace: "team",
    action: "delete",
    id: cron2.id,
  });
  assert.equal(deleted.isError, false);
  assert.deepEqual(deleted.data, { ok: true });
  assert.deepEqual(
    tracker.cronJobs().map((c) => c.id),
    [cron1.id],
  );
  assert.equal(tracker.cronRuns(cron2.id).length, 0);
});
