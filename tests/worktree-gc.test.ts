import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { openDatabase } from "../src/server/storage";
import { Problem, Tracker } from "../src/server/tracker";
import { pruneFactoryWorktrees } from "../src/server/worktree-gc";
import { removeWorktree, worktrees } from "../src/server/worktrees";
import { createIssue, type Status } from "../src/shared/model";
import { addTeam } from "./team";

const realGit = execFileSync("which", ["git"]).toString().trim();

function setup(t: TestContext) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "kestrel-worktree-gc-")));
  const db = openDatabase(join(dir, "state.sqlite"));
  addTeam(db);
  const tracker = new Tracker(db, "team");
  tracker.clearExamples();
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function repo(projectKey: string, name = projectKey.toLowerCase()) {
    const root = join(dir, name);
    mkdirSync(root, { recursive: true });
    const git = (...args: string[]) =>
      execFileSync(
        realGit,
        [
          "-c",
          "user.name=Tester",
          "-c",
          "user.email=test@example.com",
          "-c",
          "commit.gpgsign=false",
          "-C",
          root,
          ...args,
        ],
        { encoding: "utf8" },
      ).trim();
    git("init", "--quiet", "-b", "main");
    writeFileSync(join(root, "README.md"), `${name}\n`);
    git("add", ".");
    git("commit", "-qm", `Initial ${name}`);
    tracker.saveProject({ ...tracker.project(projectKey), path: root }, true);
    return { git, root };
  }

  function addWorktree(git: (...args: string[]) => string, name: string, branch: string): string {
    const wtPath = join(dir, name);
    git("worktree", "add", "-q", "-b", branch, wtPath);
    return wtPath;
  }

  function linkSession(
    project: string,
    status: Status,
    hex: string,
    options: {
      sessionStatus?: string;
      archived?: boolean;
      git: (...args: string[]) => string;
      name: string;
    },
  ) {
    const issue = tracker.create(
      createIssue.parse({ project, title: `Issue ${options.name}`, status, assignee: "AI" }),
    );
    if (options.archived) {
      db.prepare("UPDATE issues SET archived=1 WHERE key=?").run(issue.key);
    }
    const branch = `kestrel/${issue.key.toLowerCase()}-${hex}`;
    const wtPath = addWorktree(options.git, options.name, branch);
    db.prepare(
      "INSERT INTO resolution_sessions(key,thread,status,branch,started) VALUES(?,'thread-1',?,?,?)",
    ).run(issue.key, options.sessionStatus ?? "completed", branch, new Date().toISOString());
    return { issue, branch, path: wtPath };
  }

  function fakeGit(script: string) {
    const bin = join(dir, "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "git"), script);
    chmodSync(join(bin, "git"), 0o755);
    const previous = process.env.PATH;
    process.env.PATH = `${bin}:${previous}`;
    t.after(() => {
      process.env.PATH = previous;
    });
  }

  return { dir, db, tracker, repo, addWorktree, linkSession, fakeGit };
}

test("prunes clean idle factory worktrees for Done and Canceled issues and is idempotent", async (t) => {
  const { tracker, repo, linkSession } = setup(t);
  const { git } = repo("KES");

  const done = linkSession("KES", "Done", "a1b2c3d4", { git, name: "wt-done" });
  const canceled = linkSession("KES", "Canceled", "deadbeef", {
    git,
    name: "wt-canceled",
    sessionStatus: "Stopped",
  });
  const archivedDone = linkSession("KES", "Done", "12345678", {
    git,
    name: "wt-archived",
    archived: true,
  });

  const future = Date.now() + 10 * 60 * 1000;
  const first = await pruneFactoryWorktrees(tracker, { project: "KES", now: future });

  assert.equal(first.scanned, 4);
  assert.equal(first.removed.length, 3);
  assert.equal(first.skipped.length, 0);
  assert.deepEqual(first.errors, []);
  assert.ok(first.freedBytes >= 0);
  assert.equal(
    first.freedBytes,
    first.removed.reduce((sum, item) => sum + item.bytes, 0),
  );
  assert.deepEqual(
    first.removed.map((item) => item.branch).sort(),
    [done.branch, canceled.branch, archivedDone.branch].sort(),
  );
  assert.equal(existsSync(done.path), false);
  assert.equal(existsSync(canceled.path), false);
  assert.equal(existsSync(archivedDone.path), false);

  const second = await pruneFactoryWorktrees(tracker, { project: "KES", now: future });
  assert.equal(second.scanned, 1);
  assert.equal(second.removed.length, 0);
  assert.equal(second.skipped.length, 0);
  assert.equal(second.freedBytes, 0);
  assert.deepEqual(second.errors, []);
});

test("never prunes human, dirty, active-issue, orphaned, or recently active worktrees", async (t) => {
  const { tracker, db, repo, addWorktree, linkSession } = setup(t);
  const { git } = repo("KES");

  const humanPath = addWorktree(git, "wt-human", "feature/human-work");
  const nearMatchPath = addWorktree(git, "wt-near-match", "kestrel/custom-branch");

  const dirty = linkSession("KES", "Done", "11111111", { git, name: "wt-dirty" });
  writeFileSync(join(dirty.path, "uncommitted.txt"), "wip\n");
  const dirtyTracked = linkSession("KES", "Done", "11111112", { git, name: "wt-dirty-tracked" });
  writeFileSync(join(dirtyTracked.path, "README.md"), "modified\n");

  const inProgress = linkSession("KES", "In progress", "22222222", {
    git,
    name: "wt-in-progress",
  });
  const inReview = linkSession("KES", "In review", "33333333", { git, name: "wt-in-review" });
  const runningSession = linkSession("KES", "Done", "44444444", {
    git,
    name: "wt-running-session",
    sessionStatus: "running",
  });
  const activePr = linkSession("KES", "Done", "55555555", { git, name: "wt-active-pr" });
  db.prepare(
    "INSERT INTO pull_requests(key,repo,branch,sha,status,message) VALUES(?,'org/repo',?,'0000000000000000000000000000000000000000','Resolving','Resolving')",
  ).run(activePr.issue.key, activePr.branch);

  const orphanedPath = addWorktree(git, "wt-orphan", "kestrel/kes-999-abcdef01");

  const recent = linkSession("KES", "Done", "66666666", { git, name: "wt-recent" });

  const future = Date.now() + 10 * 60 * 1000;
  const report = await pruneFactoryWorktrees(tracker, {
    project: "KES",
    minIdleMs: 5 * 60 * 1000,
    now: Date.now() + 60 * 1000,
  });

  assert.equal(report.removed.length, 0);
  assert.equal(report.freedBytes, 0);
  assert.deepEqual(report.errors, []);

  for (const preserved of [
    humanPath,
    nearMatchPath,
    dirty.path,
    dirtyTracked.path,
    inProgress.path,
    inReview.path,
    runningSession.path,
    activePr.path,
    orphanedPath,
    recent.path,
  ]) {
    assert.equal(existsSync(preserved), true);
  }

  const byBranch = new Map(report.skipped.map((item) => [item.branch, item.reason]));
  assert.equal(byBranch.has("feature/human-work"), false);
  assert.equal(byBranch.has("kestrel/custom-branch"), false);
  assert.match(byBranch.get(dirty.branch) ?? "", /Local changes/i);
  assert.match(byBranch.get(dirtyTracked.branch) ?? "", /Local changes/i);
  assert.ok(byBranch.get(inProgress.branch));
  assert.ok(byBranch.get(inReview.branch));
  assert.match(byBranch.get(runningSession.branch) ?? "", /Linked T3 session/i);
  assert.match(byBranch.get(activePr.branch) ?? "", /Review in progress/i);
  assert.match(byBranch.get("kestrel/kes-999-abcdef01") ?? "", /No linked issue/i);
  assert.match(byBranch.get(recent.branch) ?? "", /active recently/i);

  // Confirm the recent worktree IS pruned once idle beyond minIdleMs, while the rest stay intact.
  const later = await pruneFactoryWorktrees(tracker, { project: "KES", now: future });
  assert.deepEqual(
    later.removed.map((item) => item.branch),
    [recent.branch],
  );
  assert.equal(existsSync(recent.path), false);
  assert.equal(existsSync(humanPath), true);
  assert.equal(existsSync(dirty.path), true);
  assert.equal(existsSync(dirtyTracked.path), true);
  assert.equal(existsSync(inProgress.path), true);
  assert.equal(existsSync(inReview.path), true);
  assert.equal(existsSync(orphanedPath), true);
});

test("dryRun reports eligible candidates without deleting directories", async (t) => {
  const { tracker, repo, linkSession } = setup(t);
  const { git } = repo("KES");

  const first = linkSession("KES", "Done", "aaaa1111", { git, name: "wt-dry-1" });
  const second = linkSession("KES", "Done", "bbbb2222", { git, name: "wt-dry-2" });
  const future = Date.now() + 10 * 60 * 1000;

  const dry = await pruneFactoryWorktrees(tracker, {
    project: "KES",
    dryRun: true,
    now: future,
  });

  assert.equal(dry.removed.length, 2);
  assert.ok(dry.freedBytes > 0);
  assert.deepEqual(dry.errors, []);
  assert.equal(existsSync(first.path), true);
  assert.equal(existsSync(second.path), true);
  assert.ok(dry.removed.every((item) => /dry run/i.test(item.reason)));

  const actual = await pruneFactoryWorktrees(tracker, {
    project: "KES",
    dryRun: false,
    now: future,
  });
  assert.equal(actual.removed.length, 2);
  assert.equal(existsSync(first.path), false);
  assert.equal(existsSync(second.path), false);
});

test("maxRemovals caps removals per sweep across eligible worktrees", async (t) => {
  const { tracker, repo, linkSession } = setup(t);
  const { git } = repo("KES");

  const one = linkSession("KES", "Done", "00000001", { git, name: "wt-cap-1" });
  const two = linkSession("KES", "Done", "00000002", { git, name: "wt-cap-2" });
  const three = linkSession("KES", "Done", "00000003", { git, name: "wt-cap-3" });
  const future = Date.now() + 10 * 60 * 1000;

  const firstSweep = await pruneFactoryWorktrees(tracker, {
    project: "KES",
    maxRemovals: 2,
    now: future,
  });

  assert.equal(firstSweep.removed.length, 2);
  assert.equal(firstSweep.skipped.length, 1);
  assert.match(firstSweep.skipped[0].reason, /Max removals/i);
  assert.deepEqual(firstSweep.errors, []);

  const remainingOnDisk = [one.path, two.path, three.path].filter((p) => existsSync(p));
  assert.equal(remainingOnDisk.length, 1);
  assert.equal(remainingOnDisk[0], firstSweep.skipped[0].path);

  const secondSweep = await pruneFactoryWorktrees(tracker, {
    project: "KES",
    maxRemovals: 2,
    now: future,
  });
  assert.equal(secondSweep.removed.length, 1);
  assert.equal(secondSweep.skipped.length, 0);
  assert.equal(existsSync(one.path), false);
  assert.equal(existsSync(two.path), false);
  assert.equal(existsSync(three.path), false);
});

test("sweeps all connected projects and isolates per-worktree and per-project errors", async (t) => {
  const { tracker, dir, repo, linkSession, fakeGit } = setup(t);
  const kes = repo("KES");
  const web = repo("WEB");
  // INF stays disconnected (path: null) and must be skipped silently.

  const kesFirst = linkSession("KES", "Done", "cafe0001", { git: kes.git, name: "wt-kes-a" });
  const kesSecond = linkSession("KES", "Done", "cafe0002", { git: kes.git, name: "wt-kes-b" });
  const webDone = linkSession("WEB", "Done", "beef0001", { git: web.git, name: "wt-web-a" });

  // Fail git worktree remove for kesFirst only; kesSecond and webDone must still succeed.
  fakeGit(`#!/bin/sh
for arg in "$@"; do
  if [ "$arg" = "${kesFirst.path}" ]; then
    for prev in "$@"; do
      if [ "$prev" = "remove" ]; then
        echo "simulated remove failure" >&2
        exit 1
      fi
    done
  fi
done
exec "${realGit}" "$@"
`);

  const future = Date.now() + 10 * 60 * 1000;
  const report = await pruneFactoryWorktrees(tracker, { now: future });

  assert.equal(report.errors.length, 1);
  assert.match(report.errors[0], new RegExp(kesFirst.branch));
  assert.equal(existsSync(kesFirst.path), true);
  assert.deepEqual(
    report.removed.map((item) => item.branch).sort(),
    [kesSecond.branch, webDone.branch].sort(),
  );
  assert.equal(existsSync(kesSecond.path), false);
  assert.equal(existsSync(webDone.path), false);

  tracker.saveProject({ ...tracker.project("INF"), path: join(dir, "missing-repo") }, true);
  const withBroken = await pruneFactoryWorktrees(tracker, { now: future });
  assert.ok(withBroken.errors.some((err) => err.startsWith("INF:")));
});

test("protects worktrees with an active factory_runs entry and prunes once terminal", async (t) => {
  const { db, tracker, repo, linkSession } = setup(t);
  const kes = repo("KES");
  const doneTree = linkSession("KES", "Done", "f00d0001", { git: kes.git, name: "wt-factory-active" });
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO factory_runs(issueKey,stage,attempt,maxAttempts,status,branch,createdAt)
     VALUES(?,'verify',1,3,'running',?,?)`,
  ).run(doneTree.issue.key, doneTree.branch, now);

  const future = Date.now() + 10 * 60 * 1000;
  const whileRunning = await pruneFactoryWorktrees(tracker, { project: "KES", now: future });
  assert.equal(whileRunning.removed.length, 0);
  assert.equal(whileRunning.skipped.length, 1);
  assert.equal(whileRunning.skipped[0].reason, "Active factory run");
  assert.equal(existsSync(doneTree.path), true);

  db.prepare("UPDATE factory_runs SET status='passed',finishedAt=? WHERE issueKey=?").run(
    now,
    doneTree.issue.key,
  );
  const afterDone = await pruneFactoryWorktrees(tracker, { project: "KES", now: future });
  assert.equal(afterDone.removed.length, 1);
  assert.equal(existsSync(doneTree.path), false);
});

test("rejects invalid GC options at the boundary", async (t) => {
  const { tracker } = setup(t);
  await assert.rejects(pruneFactoryWorktrees(tracker, { minIdleMs: -1 }), Problem);
  await assert.rejects(pruneFactoryWorktrees(tracker, { minIdleMs: Number.NaN }), Problem);
  await assert.rejects(pruneFactoryWorktrees(tracker, { maxRemovals: -1 }), Problem);
  await assert.rejects(pruneFactoryWorktrees(tracker, { maxRemovals: 1.5 }), Problem);
  await assert.rejects(pruneFactoryWorktrees(tracker, { now: Number.POSITIVE_INFINITY }), Problem);
  await assert.rejects(pruneFactoryWorktrees(tracker, { project: "NOPE" }), Problem);
});

test("matches factory_runs by worktreePath in worktrees.inUse and worktree-gc until closed and idle", async (t) => {
  const { db, tracker, repo, addWorktree } = setup(t);
  const kes = repo("KES");

  const issue = tracker.create(
    createIssue.parse({
      project: "KES",
      title: "Path-linked run",
      status: "In progress",
      assignee: "AI",
    }),
  );
  const branch = `kestrel/${issue.key.toLowerCase()}-c0ffee01`;
  const wtPath = addWorktree(kes.git, "wt-path-only", branch);
  const nowIso = new Date().toISOString();

  // Linked strictly by worktreePath (branch is NULL, no resolution_sessions entry).
  db.prepare(
    `INSERT INTO factory_runs(issueKey,stage,attempt,maxAttempts,status,branch,worktreePath,createdAt)
     VALUES(?,'implement',1,3,'running',NULL,?,?)`,
  ).run(issue.key, wtPath, nowIso);

  const inspectedActive = (await worktrees(tracker, "KES")).find((tree) => tree.path === wtPath);
  assert.ok(inspectedActive);
  assert.equal(inspectedActive.protection, "Active factory run");
  await assert.rejects(removeWorktree(tracker, inspectedActive), Problem);

  const future = Date.now() + 10 * 60 * 1000;
  const whileRunning = await pruneFactoryWorktrees(tracker, { project: "KES", now: future });
  assert.equal(whileRunning.removed.length, 0);
  assert.equal(whileRunning.skipped[0]?.reason, "Active factory run");
  assert.equal(existsSync(wtPath), true);

  // Once the factory run finishes while the issue is still open, linkedIssues protects it by path.
  db.prepare("UPDATE factory_runs SET status='passed',finishedAt=? WHERE issueKey=?").run(
    nowIso,
    issue.key,
  );
  const whileOpen = await pruneFactoryWorktrees(tracker, { project: "KES", now: future });
  assert.equal(whileOpen.removed.length, 0);
  assert.equal(whileOpen.skipped[0]?.reason, `Linked issue ${issue.key} is In progress`);
  assert.equal(existsSync(wtPath), true);

  // Once the issue is Done and idle, the path-linked worktree is reclaimed.
  db.prepare("UPDATE issues SET status='Done' WHERE key=?").run(issue.key);
  const afterDone = await pruneFactoryWorktrees(tracker, { project: "KES", now: future });
  assert.equal(afterDone.removed.length, 1);
  assert.equal(afterDone.removed[0]?.path, wtPath);
  assert.equal(existsSync(wtPath), false);
});

test("uses injected now clock for active review and factory run lease checks", async (t) => {
  const { db, tracker, repo, linkSession } = setup(t);
  const kes = repo("KES");

  const reviewTree = linkSession("KES", "Done", "aa000001", { git: kes.git, name: "wt-review-lease" });
  const factoryTree = linkSession("KES", "Done", "aa000002", { git: kes.git, name: "wt-factory-lease" });
  const wallNow = Date.now();
  const nowIso = new Date(wallNow).toISOString();

  // Leases are still in the future relative to Date.now() (+2m), but expired relative to futureNow (+10m).
  const activeRelativeToWall = wallNow + 2 * 60 * 1000;
  const futureNow = wallNow + 10 * 60 * 1000;

  db.prepare(
    `INSERT INTO pull_requests(key,repo,branch,sha,status,message,lease)
     VALUES(?,'org/repo',?,'0000000000000000000000000000000000000000','Needs attention','Paused',?)`,
  ).run(reviewTree.issue.key, reviewTree.branch, activeRelativeToWall);
  db.prepare(
    `INSERT INTO factory_runs(issueKey,stage,attempt,maxAttempts,status,branch,worktreePath,leaseUntil,createdAt)
     VALUES(?,'verify',1,3,'passed',?,?,?,?)`,
  ).run(factoryTree.issue.key, factoryTree.branch, factoryTree.path, activeRelativeToWall, nowIso);

  // At a timestamp before the leases expire, both are skipped for active leases.
  const beforeExpiry = await pruneFactoryWorktrees(tracker, {
    project: "KES",
    now: activeRelativeToWall - 10_000,
  });
  const byBranchBefore = new Map(beforeExpiry.skipped.map((item) => [item.branch, item.reason]));
  assert.equal(beforeExpiry.removed.length, 0);
  assert.equal(byBranchBefore.get(reviewTree.branch), "Review in progress");
  assert.equal(byBranchBefore.get(factoryTree.branch), "Active factory run");

  // Also verify injected past timestamps catch leases that expired relative to Date.now() but not now.
  const pastLease = wallNow - 5 * 60 * 1000;
  const pastNow = wallNow - 10 * 60 * 1000;
  db.prepare("UPDATE pull_requests SET lease=? WHERE key=?").run(pastLease, reviewTree.issue.key);
  db.prepare("UPDATE factory_runs SET leaseUntil=? WHERE issueKey=?").run(
    pastLease,
    factoryTree.issue.key,
  );
  const atPastClock = await pruneFactoryWorktrees(tracker, { project: "KES", now: pastNow });
  const byBranchPast = new Map(atPastClock.skipped.map((item) => [item.branch, item.reason]));
  assert.equal(atPastClock.removed.length, 0);
  assert.equal(byBranchPast.get(reviewTree.branch), "Review in progress");
  assert.equal(byBranchPast.get(factoryTree.branch), "Active factory run");

  // Restore future-wall leases and verify futureNow (> activeRelativeToWall) prunes both.
  db.prepare("UPDATE pull_requests SET lease=? WHERE key=?").run(
    activeRelativeToWall,
    reviewTree.issue.key,
  );
  db.prepare("UPDATE factory_runs SET leaseUntil=? WHERE issueKey=?").run(
    activeRelativeToWall,
    factoryTree.issue.key,
  );
  const afterExpiry = await pruneFactoryWorktrees(tracker, { project: "KES", now: futureNow });
  assert.deepEqual(
    afterExpiry.removed.map((item) => item.branch).sort(),
    [reviewTree.branch, factoryTree.branch].sort(),
  );
  assert.equal(existsSync(reviewTree.path), false);
  assert.equal(existsSync(factoryTree.path), false);
});
