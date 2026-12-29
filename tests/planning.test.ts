import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { openDatabase } from "../src/server/storage";
import { Tracker } from "../src/server/tracker";
import { createIssue, planKinds } from "../src/shared/model";
import { addTeam, dropFactory, dropSearch } from "./team";

function setup(t: TestContext) {
  const db = openDatabase(":memory:");
  addTeam(db);
  t.after(() => db.close());
  const tracker = new Tracker(db, "team");
  tracker.clearExamples();
  return { tracker, db, personal: new Tracker(db, "personal") };
}

test("version 6 workspaces, issue history and preferences survive the planning migration", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "kestrel-migrate-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "test.sqlite");
  const old = openDatabase(path);
  addTeam(old);
  const tracker = new Tracker(old, "team");
  const issue = tracker.create(createIssue.parse({ project: "KES", title: "Keep me" }));
  const detail = tracker.comment({ key: issue.key, body: "Prior decision" });
  const before = tracker.state();
  old.exec(
    `${dropFactory} ${dropSearch} DROP TABLE plans; ALTER TABLE issues DROP COLUMN modelOverride; ALTER TABLE resolution_sessions DROP COLUMN model; PRAGMA user_version=6`,
  );
  old.close();
  const db = openDatabase(path);
  t.after(() => db.close());
  const after = new Tracker(db, "team");
  assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, 13);
  assert.deepEqual(after.state(), before);
  assert.deepEqual(after.detail(issue.key), detail);
  const plan = after.createPlan({ title: "Offline drafts" });
  const again = openDatabase(path);
  t.after(() => again.close());
  assert.deepEqual(new Tracker(again, "team").plan(plan.id), plan);
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
});

test("plans support capture without projects, precise edits, archive, search and version conflicts", (t) => {
  const { tracker, personal, db } = setup(t);
  personal.projectAction("PER", "delete");
  assert.equal(personal.createPlan({ title: "Take notes" }).project, null);
  assert.throws(() => tracker.createPlan({ title: "  " }));
  assert.throws(() => new Tracker(db, "missing").createPlan({ title: "Oops" }), /Workspace not found/);
  assert.throws(() => tracker.createPlan({ title: "Invalid", project: "PER" }), /Project not found/);
  const start = tracker.settings().revision;
  for (const kind of planKinds)
    tracker.createPlan({ kind, title: `My ${kind}`, description: "Local draft" });
  assert.equal(tracker.settings().revision, start + planKinds.length);
  assert.equal(tracker.searchPlans({ limit: 1, offset: 1 }).plans.length, 1);
  assert.equal(tracker.issues().length, 0);
  const original = tracker.plans().find((p) => p.kind === "Idea");
  assert.ok(original);
  const { id, version } = original;
  assert.equal(original.horizon, "Later");
  assert.throws(() => personal.plan(id), /not found/);
  assert.throws(() => personal.updatePlan({ id, version, changes: { title: "Other" } }), /not found/);
  const agent = new Tracker(db, "team", "AI · test");
  const edit = agent.updatePlan({
    id,
    version,
    changes: { project: "KES", criteria: "Reopen on launch", kind: "Feature", horizon: "Next" },
  });
  assert.equal(edit.description, original.description);
  assert.equal(edit.title, original.title);
  assert.equal(edit.version, version + 1);
  assert.throws(
    () => tracker.updatePlan({ id, version, changes: { archived: true } }),
    /changed elsewhere/,
  );
  assert.throws(() => tracker.updatePlan({ id, version: edit.version, changes: {} }));
  assert.equal(
    tracker.searchPlans({ kind: "Feature", horizon: "Next", query: "LAUNCH", project: "KES" }).total,
    1,
  );
  const archived = tracker.updatePlan({ id, version: edit.version, changes: { archived: true } });
  assert.equal(tracker.searchPlans({ query: "launch" }).total, 0);
  assert.equal(tracker.searchPlans({ query: "launch", includeArchived: true }).total, 1);
  assert.throws(() => tracker.promotePlan({ id, version: archived.version, project: "KES" }), /Restore/);
  assert.equal(
    tracker.updatePlan({ id, version: archived.version, changes: { archived: false } }).criteria,
    edit.criteria,
  );
});

test("promotion is atomic, keeps the original, and never assigns or dispatches work", (t) => {
  const { tracker, personal, db } = setup(t);
  db.prepare("UPDATE settings SET options=?").run(
    JSON.stringify({ defaultAssignee: "AI", autoStart: true, t3Enabled: true }),
  );
  const p = tracker.createPlan({
    title: "Restore tabs",
    kind: "Feature",
    description: "Reopen the workspace",
    criteria: "Tabs return in order",
    priority: "High",
    horizon: "Next",
  });
  const input = { id: p.id, version: p.version, project: "KES" };
  assert.throws(() => personal.promotePlan(input), /not found/);
  assert.throws(() => tracker.promotePlan({ ...input, project: "PER" }), /Project not found/);
  db.exec(
    "CREATE TRIGGER fail_link BEFORE UPDATE OF issue ON plans BEGIN SELECT RAISE(ABORT, 'failed link'); END;",
  );
  const revision = tracker.settings().revision;
  assert.throws(() => tracker.promotePlan(input), /failed link/);
  assert.equal(tracker.settings().revision, revision);
  assert.deepEqual(tracker.plan(p.id), p);
  assert.equal(tracker.issues().length, 0);
  db.exec("DROP TRIGGER fail_link");
  const { plan, issue } = tracker.promotePlan(input);
  assert.equal(issue.title, p.title);
  assert.equal(
    issue.description,
    "Reopen the workspace\n\n## Acceptance criteria\n\nTabs return in order",
  );
  assert.equal(issue.status, "Todo");
  assert.equal(issue.priority, "High");
  assert.deepEqual(issue.labels, ["Feature"]);
  assert.equal(issue.assignee, "Unassigned");
  assert.equal(issue.jobStatus, null);
  assert.equal(tracker.claim(), null);
  assert.match(tracker.detail(issue.key).events[0].body, /Created from feature/);
  assert.equal(plan.issue, issue.key);
  assert.equal(plan.archived, true);
  assert.throws(() => tracker.promotePlan(input), /changed elsewhere/);
  assert.throws(() => tracker.promotePlan({ ...input, version: plan.version }), /already became/);
  assert.throws(
    () => tracker.updatePlan({ id: p.id, version: plan.version, changes: { archived: false } }),
    /already became/,
  );
  assert.equal(tracker.issues().length, 1);
});

test("plans respect project scope through move, archive, restore and deletion", (t) => {
  const { tracker, personal, db } = setup(t);
  const p = tracker.createPlan({ title: "Keep my notes", project: "KES" });
  const draft = tracker.createPlan({ title: "Keep my draft", project: "KES" });
  assert.throws(
    () => tracker.promotePlan({ id: p.id, version: p.version, project: "INF" }),
    /project first/,
  );
  const { issue } = tracker.promotePlan({ id: p.id, version: p.version, project: "KES" });
  tracker.projectAction("KES", "move", "personal");
  assert.equal(tracker.plans().length, 0);
  assert.equal(personal.plan(p.id).issue, issue.key);
  personal.projectAction("KES", "archive");
  assert.equal(personal.plans().length, 0);
  assert.throws(() => personal.plan(draft.id), /not found/);
  personal.projectAction("KES", "restore");
  assert.equal(personal.plans().length, 2);
  personal.projectAction("KES", "delete");
  assert.equal(personal.plan(p.id).issue, null);
  assert.equal(personal.plan(draft.id).project, null);
  assert.equal(personal.plan(p.id).title, p.title);
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
});

test("version 7 plans retain ownership, content and links through review and assignment migrations", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "kestrel-work-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "work.sqlite");
  const db = openDatabase(path);
  addTeam(db);
  const tracker = new Tracker(db, "team");
  const plan = tracker.createPlan({ kind: "Feature", title: "Restore the workspace", project: "KES" });
  const linked = tracker.promotePlan({ id: plan.id, version: plan.version, project: "KES" });
  const doc = tracker.createPlan({
    kind: "Documentation",
    title: "Snapshot",
    description:
      "Local snapshot of KES at commit abc. Scanned 12 tracked files, including 4 source files.",
  });
  const manual = tracker.createPlan({ kind: "Note", title: "Capture" });
  db.exec(
    `${dropFactory} ${dropSearch} ALTER TABLE plans DROP COLUMN createdBy; ALTER TABLE plans DROP COLUMN reviewSource; ALTER TABLE plans DROP COLUMN assignee; ALTER TABLE issues DROP COLUMN modelOverride; ALTER TABLE resolution_sessions DROP COLUMN model; PRAGMA user_version=7`,
  );
  db.close();
  const migrated = openDatabase(path);
  t.after(() => migrated.close());
  const after = new Tracker(migrated, "team");
  assert.equal(migrated.prepare("PRAGMA user_version").get()?.user_version, 13);
  assert.deepEqual(after.plan(plan.id), linked.plan);
  assert.deepEqual(after.plan(manual.id), manual);
  assert.deepEqual(after.plan(doc.id), { ...doc, reviewSource: "Code generator" });
  assert.deepEqual(migrated.prepare("PRAGMA foreign_key_check").all(), []);
});

test("all plan types can be assigned, reviewed locally and returned to review by AI edits", (t) => {
  const { tracker, db, personal } = setup(t);
  const agent = new Tracker(db, "team", "AI · editor");
  for (const kind of planKinds) {
    const plan = tracker.createPlan({ kind, title: kind, assignee: "AI", project: "KES" });
    assert.equal(plan.reviewSource, null);
    assert.equal(agent.searchPlans({ assignee: "AI", needsReview: false, kind }).total, 1);
    const submitted = agent.updatePlan({
      id: plan.id,
      version: plan.version,
      changes: { description: "Ready" },
    });
    assert.equal(submitted.reviewSource, agent.actor);
    const input = { id: submitted.id, version: submitted.version };
    assert.throws(() => agent.reviewPlan(input), /Only you/);
    assert.throws(() => personal.reviewPlan(input), /not found/);
    assert.throws(() => tracker.reviewPlan({ ...input, version: 1 }), /changed elsewhere/);
    const reviewed = tracker.reviewPlan(input);
    assert.equal(reviewed.reviewSource, null);
    assert.equal(reviewed.assignee, "Me");
    assert.equal(reviewed.description, "Ready");
    assert.equal(reviewed.version, submitted.version + 1);
    assert.throws(() => tracker.reviewPlan({ ...input, version: reviewed.version }), /not awaiting/);
    const updated = agent.updatePlan({
      id: plan.id,
      version: reviewed.version,
      changes: { title: "Changed" },
    });
    assert.equal(updated.reviewSource, agent.actor);
    const archived = tracker.updatePlan({
      id: plan.id,
      version: updated.version,
      changes: { archived: true },
    });
    assert.throws(
      () => tracker.reviewPlan({ id: archived.id, version: archived.version }),
      /not awaiting/,
    );
    assert.equal(tracker.searchPlans({ needsReview: true }).total, 0);
  }
  assert.equal(agent.createPlan({ kind: "Note", title: "Draft" }).reviewSource, agent.actor);
  assert.equal(tracker.searchPlans({ needsReview: true }).total, 1);
  assert.equal(
    tracker.searchPlans({ needsReview: true, includeArchived: true }).total,
    planKinds.length + 1,
  );
  tracker.projectAction("KES", "archive");
  assert.equal(tracker.state().archivedProjectItems.length, planKinds.length);
  assert.equal(personal.state().archivedProjectItems.length, 0);
  assert.equal(db.prepare("SELECT count(*) count FROM ai_jobs").get()?.count, 0);
  assert.equal(tracker.issues().length, 0);
});
