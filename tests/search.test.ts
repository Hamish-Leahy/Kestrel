import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { type Database, openDatabase, transaction } from "../src/server/storage";
import { Tracker } from "../src/server/tracker";
import { openVault } from "../src/server/vault";
import { createIssue, matchEnd, matchStart, search } from "../src/shared/model";
import { addTeam, dropFactory, dropSearch } from "./team";

function helpers(db: Database) {
  const tracker = new Tracker(db, "team");
  return {
    db,
    tracker,
    create: (title: string, extra: object = {}) =>
      tracker.create(createIssue.parse({ title, project: "KES", ...extra })),
    find: (query: string, extra: object = {}) =>
      tracker.search(search.parse({ query, ...extra })).issues.map((i) => i.key),
    all: (query: string) => tracker.searchAll({ query }).matches.map((m) => m.issue ?? m.plan),
  };
}
function setup(t: TestContext) {
  const db = openDatabase(":memory:");
  addTeam(db);
  t.after(() => db.close());
  return helpers(db);
}

test("title matches outrank any description match for issues and plans", (t) => {
  const { tracker, create, find, all } = setup(t);
  const filler = "unrelated words that make this title much longer than usual";
  const issue = create(`Orbit ${filler} ${filler}`, { description: `${filler} `.repeat(200) });
  const body = create("Short", { description: "orbit ".repeat(50) });
  const plan = tracker.createPlan({ title: `Plan the orbit ${filler}`, description: filler });
  const note = tracker.createPlan({ title: "Note", criteria: "orbit orbit orbit" });
  assert.deepEqual(find("orbit"), [issue.key, body.key]);
  assert.deepEqual(
    tracker.searchPlans({ query: "orbit" }).plans.map((p) => p.id),
    [plan.id, note.id],
  );
  const ranked = all("orbit");
  assert.deepEqual(new Set(ranked.slice(0, 2)), new Set([issue.key, plan.id]));
  assert.deepEqual(new Set(ranked.slice(2)), new Set([body.key, note.id]));

  // A word in the title still wins when the other word is only in the description.
  const split = create("Lunar", { description: "calendar" });
  const both = create("Other", { description: "lunar calendar lunar calendar" });
  const full = create("The lunar calendar");
  assert.deepEqual(find("lunar calendar"), [full.key, split.key, both.key]);
});

test("search matches keys, labels, prefixes and accents, and treats operators as text", (t) => {
  const { create, find } = setup(t);
  const first = create("Café menu", { labels: ["Design"], description: "see src/server/tracker.ts" });
  for (let n = 0; n < 9; n++) create(`Mentions ${first.key}`);
  assert.equal(find(first.key.toLowerCase())[0], first.key);
  for (const query of ["CAFE", "caf", "design", "src/server/track", "menu design", "cafe --- menu"])
    assert.deepEqual(find(query), [first.key], query);
  for (const query of ["cafe missing", "---", '"', "NOT", "title:menu", "menu\0)"])
    assert.doesNotThrow(() => find(query), query);
  assert.deepEqual(find("cafe missing"), []);
  assert.deepEqual(find("---"), []);
  assert.deepEqual(find('"menu* ('), [first.key]);
});

test("highlights mark the matched words and appear only for a query", (t) => {
  const { tracker, create } = setup(t);
  create("Fix satellite sync", { description: `${"word ".repeat(80)}the satellite drifts` });
  const [match] = tracker.searchAll({ query: "sat" }).matches;
  assert.equal(match.title, `Fix ${matchStart}satellite${matchEnd} sync`);
  assert.ok(match.excerpt.includes(`the ${matchStart}satellite${matchEnd} drifts`));
  const [issue] = tracker.search(search.parse({ query: "sat" })).issues;
  assert.equal(issue.match?.title, "Fix <mark>satellite</mark> sync");
  assert.equal("match" in tracker.search(search.parse({})).issues[0], false);
});

test("the index follows edits, deletes and rollbacks", (t) => {
  const { db, tracker, create, find, all } = setup(t);
  const issue = create("Alpha", { labels: ["Bug"] });
  assert.throws(
    () =>
      transaction(db, () => {
        db.prepare("UPDATE issues SET title='Rolled' WHERE key=?").run(issue.key);
        assert.deepEqual(find("rolled"), [issue.key]);
        throw new Error("stop");
      }),
    /stop/,
  );
  assert.deepEqual(find("rolled"), []);
  assert.deepEqual(find("alpha"), [issue.key]);
  tracker.update({ key: issue.key, version: 1, changes: { title: "Beta", labels: ["Docs"] } });
  assert.deepEqual([find("alpha"), find("bug"), find("beta docs")], [[], [], [issue.key]]);

  const plan = tracker.createPlan({ title: "Gamma", project: "KES" });
  tracker.updatePlan({ id: plan.id, version: 1, changes: { criteria: "delta" } });
  assert.deepEqual(all("delta"), [plan.id]);
  const promoted = tracker.promotePlan({ id: plan.id, version: 2, project: "KES" }).issue;
  assert.deepEqual(all("gamma"), [promoted.key, plan.id], "archived copies rank below live work");

  tracker.projectAction("KES", "archive");
  assert.deepEqual(all("gamma"), []);
  tracker.projectAction("KES", "restore");
  tracker.projectAction("KES", "delete");
  assert.deepEqual(all("gamma"), [plan.id]);
  assert.deepEqual(all("beta"), []);
  assert.deepEqual(all(promoted.key), []);
});

test("results stay inside the workspace and honor filters and paging", (t) => {
  const { db, tracker, create, find } = setup(t);
  const keys = [create("Sync one"), create("Sync two", { priority: "High" })].map((i) => i.key);
  assert.equal(new Tracker(db, "personal").searchAll({ query: "sync one" }).matches.length, 0);
  assert.deepEqual(find("sync", { priority: "High" }), [keys[1]]);
  assert.deepEqual(
    [...find("sync", { limit: 1 }), ...find("sync", { limit: 1, offset: 1 })].sort(),
    keys,
  );
  tracker.update({ key: keys[0], version: 1, changes: { archived: true } });
  assert.deepEqual(find("sync"), [keys[1]]);
  assert.deepEqual(find("sync", { includeArchived: true }), [keys[1], keys[0]]);
});

test("a version 11 database builds its index on open, plain and encrypted", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "kestrel-search-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const password = "a temporary database password";
  for (const [name, open] of [
    ["plain", (path: string) => openDatabase(path)],
    ["vault", (path: string, create = false) => openVault(path, password, create)],
  ] as const) {
    const path = join(dir, `${name}.sqlite`);
    const old = open(path, true);
    addTeam(old);
    const before = helpers(old);
    const gone = before.create("Deleted row");
    const issue = before.create("Existing work", { labels: ["Docs"] });
    const plan = before.tracker.createPlan({ title: "Existing plan", criteria: "Ship it" });
    old.prepare("DELETE FROM events WHERE key=?").run(gone.key);
    old.prepare("DELETE FROM issues WHERE key=?").run(gone.key);
    old.exec(`${dropFactory} ${dropSearch} PRAGMA user_version=11`);
    old.close();

    const db = open(path);
    const after = helpers(db);
    assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, 13);
    assert.deepEqual(after.all("docs"), [issue.key]);
    assert.deepEqual(after.all("ship"), [plan.id]);
    // Encrypted backups use VACUUM INTO, which may renumber the implicit issue rowids.
    const copy = join(dir, `${name}-copy.sqlite`);
    db.prepare("VACUUM INTO ?").run(copy);
    db.close();
    const restored = open(copy);
    const again = helpers(restored);
    again.tracker.update({ key: issue.key, version: 1, changes: { title: "Renamed" } });
    assert.deepEqual(again.all("renamed"), [issue.key]);
    assert.deepEqual(again.all("existing"), [plan.id]);
    restored.close();
  }
});
