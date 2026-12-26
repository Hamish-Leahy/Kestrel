import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { discover, scanCode } from "../src/server/discovery";
import { extractKeys, linkedDiff, repoLogos, repositories } from "../src/server/git";
import { openDatabase } from "../src/server/storage";
import { githubOrigin, ingest, Synchronizer } from "../src/server/sync";
import {
  initSessions,
  launch,
  parseLaunch,
  refreshSession,
  startAssigned,
  threadState,
} from "../src/server/t3";
import { Tracker } from "../src/server/tracker";
import { removeWorktree, worktrees } from "../src/server/worktrees";
import { createIssue, search } from "../src/shared/model";
import { addTeam } from "./team";

function setup(t: TestContext) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "kestrel-test-")));
  const db = openDatabase(join(dir, "state.sqlite"));
  addTeam(db);
  initSessions(db);
  const tracker = new Tracker(db, "team");
  tracker.clearExamples();
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const create = (title: string, extra: object = {}) =>
    tracker.create(createIssue.parse({ title, project: "KES", ...extra }));
  function fixture() {
    const root = join(dir, "Team", "Test project");
    mkdirSync(root, { recursive: true });
    const git = (...args: string[]) =>
      execFileSync("git", [
        "-c",
        "user.name=Tester",
        "-c",
        "user.email=test@example.com",
        "-c",
        "commit.gpgsign=false",
        "-C",
        root,
        ...args,
      ]);
    git("init", "--quiet", "-b", "main");
    writeFileSync(join(root, "logo.svg"), '<svg xmlns="http://www.w3.org/2000/svg"/>');
    git("add", ".");
    git("commit", "-qm", "Initial commit");
    tracker.saveProject({ ...tracker.project("KES"), path: root }, true);
    return { git, root };
  }
  return { db, tracker, dir, create, fixture };
}

test("durable issue edits are versioned, scoped and auditable", (t) => {
  const { db, tracker, dir, create } = setup(t);
  const issue = create("Fix satellite sync", { labels: ["Bug", "Bug"] });
  assert.deepEqual(issue.labels, ["Bug"]);
  const other = openDatabase(join(dir, "state.sqlite"));
  t.after(() => other.close());
  const agent = new Tracker(other, "team", "AI · test");
  const updated = agent.update({ key: issue.key, version: 1, changes: { status: "In review" } });
  assert.equal(updated.title, issue.title);
  assert.throws(
    () => tracker.update({ key: issue.key, version: 1, changes: { title: "stale" } }),
    /changed elsewhere/,
  );
  assert.throws(() => new Tracker(db, "personal").get(issue.key), /not found/);
  tracker.comment({ key: issue.key, body: "Checked locally" });
  assert.equal(agent.get(issue.key).comments, 1);
  assert.equal(tracker.detail(issue.key).events[1].actor, "AI · test");
  assert.equal(tracker.search(search.parse({ query: "SATELLITE" })).total, 1);
  assert.throws(() => create("bad", { parent: "KES-99999" }));
  assert.equal(Number(create("next").key.split("-")[1]), Number(issue.key.split("-")[1]) + 1);
});
test("archiving Done issues checks the whole batch and records each change", (t) => {
  const { tracker, db, create } = setup(t);
  const first = create("First", { status: "Done" });
  const second = create("Second", { status: "Done", project: "WEB" });
  const canceled = create("Canceled", { status: "Canceled" });
  const ref = ({ key, version }: typeof first) => ({ key, version });
  const archive = (last: typeof first) => tracker.archiveDone({ issues: [ref(first), ref(last)] });

  assert.throws(() => archive(canceled), /no longer in Done/);
  assert.throws(() => archive({ ...second, version: second.version + 1 }), /changed elsewhere/);
  assert.throws(() => new Tracker(db, "personal").archiveDone({ issues: [ref(first)] }), /not found/);
  assert.deepEqual(tracker.get(first.key), first);
  assert.equal(tracker.detail(first.key).events.length, 1);

  assert.deepEqual(archive(second), { archived: 2 });
  for (const item of [first, second]) {
    const { issue, events } = tracker.detail(item.key);
    assert.equal(issue.archived, true);
    assert.equal(issue.status, "Done");
    assert.equal(issue.version, item.version + 1);
    assert.equal(events.at(-1)?.body, "Archived this issue");
  }
  assert.deepEqual(tracker.get(canceled.key), canceled);
});
test("claims skip blocked work and cannot be repeated", (t) => {
  const { tracker, db, create } = setup(t);
  db.prepare("UPDATE settings SET options=?").run(JSON.stringify({ autoStart: false }));
  const a = create("Dependency");
  const b = create("Blocked", { assignee: "AI", blockedBy: a.key, priority: "Urgent" });
  const c = create("Ready", { assignee: "AI" });
  assert.throws(
    () => tracker.update({ key: a.key, version: 1, changes: { blockedBy: b.key } }),
    /cycle/,
  );
  assert.equal(tracker.claim()?.issue.key, c.key);
  assert.equal(new Tracker(db, "team", "agent").claim(), null);
  tracker.update({ key: a.key, version: 1, changes: { status: "Done" } });
  assert.equal(tracker.claim()?.issue.key, b.key);
});
test("workspace creation, moving, archiving, restoring, deleting and exclusion", async (t) => {
  const { tracker, db, dir, create, fixture } = setup(t);
  const { root } = fixture();
  const issue = create("Scoped");
  const id = tracker.createWorkspace({ name: "New team", logo: null }).id;
  const moved = new Tracker(db, id);
  tracker.projectAction("KES", "move", id);
  assert.throws(() => tracker.get(issue.key));
  moved.projectAction("KES", "archive");
  assert.equal(moved.issues().length, 0);
  assert.equal(moved.projects(true).length, 1);
  moved.projectAction("KES", "restore");
  assert.equal(moved.get(issue.key).title, "Scoped");
  moved.projectAction("KES", "delete");
  assert.equal(discover(await scanCode(dir), tracker).repositories.length, 0);
  assert.ok(realpathSync(root));
  assert.equal(db.prepare("PRAGMA foreign_key_check").all().length, 0);
});
test("nested repository discovery groups worktrees, excludes symlinks and tracks Git keys", async (t) => {
  const { tracker, dir, create, fixture } = setup(t);
  const { git, root } = fixture();
  const issue = create("Branch test");
  git("branch", `fix/${issue.key.toLowerCase()}-test`);
  git("commit", "--allow-empty", "-qm", `Resolve ${issue.key}`);
  git("worktree", "add", "-q", "-b", "feature", join(dir, "alt"));
  symlinkSync(root, join(dir, "symlink"));
  const scan = await scanCode(dir);
  assert.equal(scan.trees.length, 2);
  assert.equal(discover(scan, tracker).repositories.length, 0);
  const [repo] = await repositories(tracker, "KES");
  assert.equal(repo.refs.filter((r) => r.keys.includes(issue.key)).length, 2);
  assert.deepEqual(extractKeys("XKES-1 KES-10", new Set(["KES-1"])), []);
  assert.equal((await repoLogos(root))[0].file, "logo.svg");
});
test("one-way import ignores duplicates, follows source updates, respects local edits", (t) => {
  const { tracker } = setup(t);
  const p = tracker.project("KES");
  assert.equal(githubOrigin("git@github.com:org/repo.git"), "org/repo");
  assert.equal(githubOrigin("https://github.com.evil.invalid/org/repo"), null);
  const now = new Date().toISOString();
  const raw = {
    number: 22,
    body: "Body",
    title: "Example",
    state: "OPEN" as const,
    createdAt: now,
    updatedAt: now,
    closedAt: null,
    labels: { nodes: [] },
  };
  const importOne = (title: string) => ingest(tracker, p, "org/repo", [{ ...raw, title }]);
  assert.equal(importOne("One").imported, 1);
  assert.equal(importOne("One").imported, 0);
  assert.equal(importOne("Two").updated, 1);
  const [i] = tracker.issues();
  tracker.update({ key: i.key, version: i.version, changes: { title: "Local" } });
  assert.equal(importOne("Three").updated, 0);
  assert.equal(tracker.get(i.key).title, "Local");
});
test("import truncates long GitHub fields without splitting characters or resyncing", (t) => {
  const { tracker } = setup(t);
  const now = new Date().toISOString();
  const raw = {
    number: 23,
    title: `${"t".repeat(239)}😀`,
    body: `${"b".repeat(49999)}😀`,
    state: "OPEN" as const,
    createdAt: now,
    updatedAt: now,
    closedAt: null,
    labels: { nodes: [{ name: `${"l".repeat(31)}😀` }] },
  };
  const run = () => ingest(tracker, tracker.project("KES"), "org/repo", [raw]);
  assert.equal(run().imported, 1);
  const [issue] = tracker.issues();
  assert.equal(issue.title, "t".repeat(239));
  assert.equal(issue.description, "b".repeat(49999));
  assert.deepEqual(issue.labels, ["l".repeat(31)]);
  // A split character never matched its stored copy, so every sync updated it.
  assert.equal(run().updated, 0);
});
test("sync closes imported issues when closed issues are not included", async (t) => {
  const { db, tracker, dir, fixture } = setup(t);
  const { git } = fixture();
  git("remote", "add", "origin", "https://github.com/org/repo.git");
  // A fake gh returns fixture data and, like the real CLI, exits 1 when an issue is missing.
  const file = join(dir, "remote.json");
  const log = join(dir, "queries.log");
  writeFileSync(
    join(dir, "gh"),
    `#!${process.execPath}
const fs = require("node:fs");
const query = process.argv.find((a) => a.startsWith("query="));
fs.appendFileSync(${JSON.stringify(log)}, query + "\\n");
const all = JSON.parse(fs.readFileSync(${JSON.stringify(file)}, "utf8"));
if (query.includes("issues(first")) {
  const nodes = all.filter((i) => i.state === "OPEN" || query.includes("CLOSED"));
  console.log(JSON.stringify([{ data: { repository: { issues: { nodes } } } }]));
} else {
  const repository = {};
  for (const [, n] of query.matchAll(/issue\\(number:(\\d+)\\)/g))
    repository["i" + n] = all.find((i) => i.number === Number(n)) ?? null;
  console.log(JSON.stringify({ data: { repository } }));
  if (Object.values(repository).includes(null)) process.exitCode = 1;
}
`,
    { mode: 0o755 },
  );
  const path = process.env.PATH;
  process.env.PATH = `${dir}:${path}`;
  t.after(() => {
    process.env.PATH = path;
  });
  const past = "2026-01-01T00:00:00Z";
  const issue = (number: number, closedAt: string | null = null) => ({
    number,
    title: `Remote ${number}`,
    body: "Body",
    state: closedAt ? "CLOSED" : "OPEN",
    createdAt: past,
    updatedAt: closedAt ?? past,
    closedAt,
    labels: { nodes: [] },
  });
  const publish = (...issues: object[]) => writeFileSync(file, JSON.stringify(issues));
  const settings = tracker.settings();
  tracker.configure(
    settings.name,
    { name: "Team", logo: null },
    { ...tracker.options(), autoConnect: false, github: true, includeClosed: false, aiClaims: true },
  );
  const sync = async () => {
    const report = await new Synchronizer(db).sync();
    assert.deepEqual(report.errors, []);
    return report;
  };
  const local = (number: number) => {
    const found = tracker.issues().find((i) => i.source?.endsWith(`/issues/${number}`));
    assert.ok(found);
    return found;
  };
  const edit = (number: number, changes: object) => {
    const { key, version } = local(number);
    tracker.update({ key, version, changes });
  };
  publish(...[1, 2, 3, 4, 5].map((n) => issue(n)));
  assert.equal((await sync()).imported, 5);
  edit(2, { assignee: "AI", title: "Local title" });
  db.prepare("INSERT OR REPLACE INTO ai_jobs(key,status,created) VALUES(?,'Queued',?)").run(
    local(2).key,
    past,
  );
  edit(3, { status: "In progress" });

  // 1 is unedited, 2 is assigned to AI, 3 has started, 4 was deleted, 5 is open, 6 was never imported.
  const closed = new Date().toISOString();
  publish(issue(1, closed), issue(2, closed), issue(3, closed), issue(5), issue(6, closed));
  const report = await sync();
  assert.equal(report.imported, 0);
  assert.equal(report.updated, 2);
  assert.equal(local(1).status, "Done");
  assert.equal(local(2).status, "Done");
  assert.equal(local(2).title, "Local title");
  assert.equal(local(2).assignee, "AI");
  assert.equal(local(2).jobStatus, null);
  assert.equal(local(3).status, "In progress");
  assert.equal(local(4).status, "Todo");
  assert.equal(local(5).status, "Todo");
  assert.equal(tracker.claim(), null);
  assert.doesNotMatch(readFileSync(log, "utf8"), /issue\(number:(3|5|6)\)/);

  // A local reopen wins until GitHub closes the issue again.
  edit(2, { title: "Reopened", status: "Todo" });
  assert.equal((await sync()).updated, 0);
  assert.equal(local(2).status, "Todo");
  const later = new Date(Date.now() + 1000).toISOString();
  publish(issue(1, closed), issue(2, later), issue(3, closed), issue(5));
  assert.equal((await sync()).updated, 1);
  assert.equal(local(2).status, "Done");
});
test("issue model overrides the default and stays bound to the session", async (t) => {
  const { tracker, fixture, create } = setup(t);
  fixture();
  const { key } = create("Choose model");
  tracker.update({ key, version: 1, changes: { modelOverride: "claudeAgent/claude-sonnet-5-6" } });
  await launch(tracker, key, 2, async (args) => {
    if (args[1] === "list") return "[]";
    assert.equal(args[args.indexOf("--provider") + 1], "claudeAgent");
    assert.equal(args[args.indexOf("--model") + 1], "claude-sonnet-5-6");
    assert.ok(!args.includes("--option"));
    return JSON.stringify({ threadId: "test123", link: "https://app.t3.codes/test" });
  });
  assert.equal(tracker.get(key).sessionModel, "claudeAgent/claude-sonnet-5-6");
  assert.throws(() => tracker.update({ key, version: 3, changes: { modelOverride: null } }), /linked/);
});
test("T3 accepts MCP-prefixed thread IDs and launches the exact model once", async (t) => {
  const { tracker, fixture, create } = setup(t);
  fixture();
  const issue = create("Fix server");
  const threadId = "mcp:ab34948e-35f2-4dfd-bb23-86b0f4d3cdfa";
  const link = "https://app.t3.codes/threads/test/mcp%3Aexample";
  assert.equal(parseLaunch(JSON.stringify({ threadId, link }))?.thread, threadId);
  assert.equal(parseLaunch(threadId)?.thread, threadId);
  let launches = 0;
  async function cli(args: string[], message?: string) {
    if (args[1] === "list") return "[]";
    if (args[1] === "show") return JSON.stringify({ thread: { threadId, link, status: "completed" } });
    assert.ok(
      args.includes("gpt-6.3-astra") && args.includes("--worktree") && message?.includes(issue.title),
    );
    launches++;
    return JSON.stringify({ threadId, link });
  }
  const result = await launch(tracker, issue.key, 1, cli);
  assert.equal(result?.link, link);
  assert.equal(tracker.get(issue.key).status, "In progress");
  await assert.rejects(launch(tracker, issue.key, 2, cli), /already linked/);
  assert.equal(launches, 1);
  assert.equal((await refreshSession(tracker, issue.key, cli))?.status, "completed");
});
test("only the linked assistant reply is shown on a live session check", async (t) => {
  const { tracker, fixture, create } = setup(t);
  fixture();
  const issue = create("Check the agent handoff");
  const threadId = "mcp:local-test";
  const link = "https://app.t3.codes/threads/test";
  const launched = await launch(tracker, issue.key, issue.version, async (args) =>
    args[1] === "list" ? "[]" : JSON.stringify({ threadId, link }),
  );
  assert.ok(launched);
  const thread = { threadId, link, branch: launched.branch, status: "waiting" };
  const check = (role: string, changes = {}) =>
    refreshSession(tracker, issue.key, async () =>
      JSON.stringify({
        thread: { ...thread, ...changes },
        messages: [{ role, text: "Check [file](/private/project/file.ts) before continuing?" }],
      }),
    );
  const result = await check("assistant");
  assert.equal(result?.status, "Waiting for input");
  assert.equal(result?.reply, "Check [file] before continuing?");
  assert.equal((await check("user"))?.reply, undefined);
  assert.equal((await check("assistant", { branch: "another" }))?.reply, undefined);
  assert.equal((await check("assistant", { threadId: "another" }))?.reply, undefined);
  assert.equal(tracker.detail(issue.key).issue.comments, 0);
  assert.equal(
    tracker.detail(issue.key).events.some((e) => e.body.includes("continuing?")),
    false,
  );
});
test("T3 can recover a lost launch response by matching the exact worktree branch", async (t) => {
  const { tracker, fixture, create } = setup(t);
  fixture();
  const issue = create("Reconnect");
  const row = {
    title: `${issue.key} · Reconnect`,
    model: "gpt-6.3-astra",
    threadId: "mcp:abc123",
    branch: "",
    status: "running",
  };
  const result = await launch(tracker, issue.key, 1, async (args) => {
    if (args[1] === "list") return JSON.stringify([row]);
    if (args[1] === "show") return JSON.stringify({ thread: row });
    row.branch = args[args.indexOf("--branch") + 1];
    return "{}";
  });
  assert.equal(result?.thread, "mcp:abc123");
});
test("human assignment automatically starts once and notifies the selected reviewer only on completion", async (t) => {
  const { db, tracker, create, fixture } = setup(t);
  fixture();
  const item = create("Human handoff");
  const assigned = tracker.update({
    key: item.key,
    version: 1,
    changes: { assignee: "AI", reviewer: "Reviewer" },
  });
  assert.equal(assigned.jobStatus, "Queued");
  assert.equal(tracker.claim(), null);
  let count = 0;
  const row = {
    threadId: "mcp:abc123",
    link: "https://app.t3.codes/threads/test/mcp%3Aabc123",
    status: "running",
  };
  const cli = async (args: string[]) => {
    if (args[1] === "list") return "[]";
    if (args[1] === "show") return JSON.stringify({ thread: row });
    count++;
    return JSON.stringify(row);
  };
  await Promise.all([startAssigned(db, cli), startAssigned(db, cli)]);
  assert.equal(count, 1);
  assert.equal(tracker.get(item.key).status, "In progress");
  row.status = "interrupted";
  assert.equal((await refreshSession(tracker, item.key, cli))?.status, "Stopped");
  assert.equal(tracker.get(item.key).status, "In progress");
  row.status = "completed";
  await refreshSession(tracker, item.key, cli);
  await refreshSession(tracker, item.key, cli);
  assert.equal(tracker.get(item.key).status, "In review");
  assert.equal(tracker.state().alerts.filter((a) => a.message.includes("Reviewer")).length, 1);
  assert.equal(
    threadState({ thread: { status: "failed" }, error: "You ran out of credits" }).status,
    "Out of credits",
  );
  assert.equal(
    threadState({ thread: { status: "waiting", pendingRequestCount: 1 } }).status,
    "Waiting for input",
  );
});
test("bulk deletion is transactional and manually removed repos remain excluded", async (t) => {
  const { tracker, create, fixture, dir } = setup(t);
  fixture();
  const first = create("Linked");
  const second = create("Other", { project: "INF", parent: first.key });
  assert.throws(() => tracker.batchProjects(["KES", "BAD"], "delete"));
  assert.equal(tracker.get(first.key).title, "Linked");
  tracker.batchProjects(["KES", "WEB"], "delete");
  assert.equal(tracker.get(second.key).parent, null);
  assert.equal(discover(await scanCode(dir), tracker).repositories.length, 0);
});

test("worktree cleanup verifies the registered checkout and keeps its branch", async (t) => {
  const { tracker, dir, fixture } = setup(t);
  const { git, root } = fixture();
  const path = join(dir, "old checkout");
  git("worktree", "add", "-qb", "topic", path);
  const [main, linked] = await worktrees(tracker, "KES");
  assert.equal(main.path, root);
  assert.equal(main.protection, "Main worktree");
  assert.equal(linked.protection, "");
  assert.ok(linked.bytes !== null && linked.bytes > 0);
  await assert.rejects(removeWorktree(tracker, main), /protected/);
  await assert.rejects(removeWorktree(tracker, { ...linked, path: dir }), /protected/);
  await assert.rejects(removeWorktree(tracker, { ...linked, identity: "stale" }), /protected/);
  git("worktree", "lock", path);
  await assert.rejects(removeWorktree(tracker, linked), /protected/);
  git("worktree", "unlock", path);
  writeFileSync(join(root, ".git/info/exclude"), "private.txt\n");
  for (const file of ["private.txt", "local", "logo.svg"]) {
    writeFileSync(join(path, file), "unsaved");
    await assert.rejects(removeWorktree(tracker, linked), /protected/);
    rmSync(join(path, file));
  }
  git("-C", path, "restore", "logo.svg");
  git("-C", path, "commit", "--allow-empty", "-qm", "Moved");
  await assert.rejects(removeWorktree(tracker, linked), /protected/);
  const current = (await worktrees(tracker, "KES"))[1];
  await removeWorktree(tracker, current);
  assert.equal((await worktrees(tracker, "KES")).length, 1);
  assert.equal(git("rev-parse", "topic").toString().trim(), current.head);
});

test("worktrees bound to a Kestrel session or detached from a branch are protected", async (t) => {
  const { tracker, dir, fixture, create, db } = setup(t);
  const { git } = fixture();
  const path = join(dir, "session");
  git("worktree", "add", "-qb", "session", path);
  const linked = (await worktrees(tracker, "KES"))[1];
  const issue = create("Work in progress");
  db.prepare("INSERT INTO resolution_sessions(key,status,branch,started) VALUES(?,?,?,?)").run(
    issue.key,
    "running",
    "session",
    new Date().toISOString(),
  );
  await assert.rejects(removeWorktree(tracker, linked), /protected/);
  assert.equal((await worktrees(tracker, "KES"))[1].protection, "Linked T3 session");
  git("-C", path, "checkout", "-q", "--detach");
  assert.equal((await worktrees(tracker, "KES"))[1].protection, "Detached HEAD");
});

test("issue diffs only read linked revisions and preserve paths, binary markers and whitespace", async (t) => {
  const { create, fixture, tracker } = setup(t);
  const { key } = create("Review feature");
  const { git, root } = fixture();
  const base = git("rev-parse", "HEAD").toString().trim();
  tracker.link(key, base, false);
  const first = await linkedDiff(tracker, { type: "commit", key, id: base });
  assert.equal(first.files[0].path, "logo.svg");
  const title = `feature/${key}`;
  git("checkout", "-qb", title);
  writeFileSync(join(root, "new file.ts"), "const n = 1;   \n");
  writeFileSync(join(root, "binary"), "\0\0");
  git("add", ".");
  git("commit", "-qm", `${key} feature`);
  const id = git("rev-parse", "HEAD").toString().trim();
  const diff = await linkedDiff(tracker, { type: "branch", title, id, key });
  assert.equal(diff.base, base);
  assert.match(diff.files[0].patch, /Binary files/);
  assert.equal(diff.files[1].path, "new file.ts");
  assert.match(diff.files[1].patch, /\+const n = 1; {3}\n$/);
  assert.deepEqual(await linkedDiff(tracker, { type: "commit", id, key }), diff);
  await assert.rejects(
    linkedDiff(tracker, { type: "commit", id, key: create("Other").key }),
    /link changed/,
  );
});
