import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { Reviews } from "../src/server/reviews";
import { openDatabase } from "../src/server/storage";
import { reviewReport } from "../src/server/t3";
import { Tracker } from "../src/server/tracker";
import { approval, createIssue } from "../src/shared/model";

function setup(t: TestContext) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "kestrel-review-")));
  const db = openDatabase(join(dir, "db.sqlite"));
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const root = join(dir, "Main checkout"),
    tree = join(dir, "Worktree"),
    remote = join(dir, "origin.git");
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-C", cwd, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  git(dir, "init", "--quiet", "-b", "main", root);
  git(dir, "init", "--quiet", "--bare", "-b", "main", remote);
  git(root, "config", "user.email", "tester@example.com");
  git(root, "config", "user.name", "Local Tester");
  git(root, "config", "commit.gpgsign", "false");
  writeFileSync(join(root, "README.md"), "original\n");
  git(root, "add", ".");
  git(root, "commit", "-qm", "Initial");
  git(root, "remote", "add", "origin", "https://github.com/example/project.git");
  git(root, "update-ref", "refs/remotes/origin/main", "HEAD");
  git(root, "push", remote, "main");
  const tracker = new Tracker(db, "hld");
  tracker.clearExamples();
  tracker.saveProject({ ...tracker.project("KES"), path: root }, true);
  const { key, version } = tracker.create(
    createIssue.parse({
      project: "KES",
      title: "Issue with $ and quotes",
      status: "In review",
      assignee: "AI",
      reviewer: "Reviewer",
      description: "Requirements",
      labels: ["Bug"],
    }),
  );
  const branch = `kestrel/${key.toLowerCase()}-a1b2c3d4`;
  git(root, "worktree", "add", "-q", "-b", branch, tree);
  writeFileSync(join(root, "README.md"), "private local work\n");
  writeFileSync(join(tree, "README.md"), "changed by AI\n");
  writeFileSync(join(tree, "new file.txt"), "new\n");
  db.prepare("UPDATE issues SET source='https://github.com/example/project/issues/81' WHERE key=?").run(
    key,
  );
  db.prepare(
    "INSERT INTO resolution_sessions(key,thread,status,branch,started) VALUES(?,'mcp:example','completed',?,?)",
  ).run(key, branch, new Date().toISOString());
  const actions: string[] = [];
  type Host = NonNullable<ConstructorParameters<typeof Reviews>[1]>;
  const pull: Awaited<ReturnType<Host["read"]>> = {
    number: 42,
    state: "OPEN",
    headRefName: branch,
    headRefOid: "",
    baseRefName: "main",
    isCrossRepository: false,
    isDraft: false,
    mergeStateStatus: "CLEAN",
    reviewDecision: "",
    statusCheckRollup: [{ conclusion: "SUCCESS" }],
  };
  const host: Host = {
    canonical: async (repo) => (repo === "example/project" ? "example/renamed" : repo),
    report: async (current) =>
      reviewReport(current, async () =>
        JSON.stringify({
          thread: { threadId: current.thread, branch, status: "completed" },
          messages: [{ role: "assistant", text: "Added tests. All passed." }],
        }),
      ),
    find: async () => undefined,
    push: async (path, repo, ref, sha) => {
      assert.equal(path, root);
      assert.equal(repo, "example/project");
      assert.equal(ref, branch);
      actions.push("push");
      git(root, "push", remote, `${sha}:refs/heads/${ref}`);
      pull.headRefOid = git(remote, "rev-parse", ref);
    },
    create: async (repo, input) => {
      assert.equal(repo, "example/renamed");
      assert.match(input.body, /example\/renamed\/issues\/81/);
      assert.equal(input.branch, branch);
      assert.match(input.body, /issues\/81/);
      assert.match(input.body, /All passed/);
      assert.match(input.body, /Human reviewer: Reviewer/);
      actions.push("create");
      return pull.number;
    },
    read: async () => pull,
    merge: async (repo, n, sha) => {
      assert.equal(repo, "example/renamed");
      assert.equal(n, 42);
      assert.equal(sha, git(remote, "rev-parse", branch));
      actions.push("merge");
      git(remote, "update-ref", "refs/heads/main", sha);
      pull.state = "MERGED";
      pull.mergeCommit = { oid: sha };
    },
  };
  const reviews = new Reviews(db, host);
  async function preview() {
    const version = tracker.get(key).version;
    const plan = await reviews.preview(tracker, key, version);
    return approval.parse({
      key,
      version,
      ...approval.omit({ key: true, version: true }).strip().parse(plan),
    });
  }
  return {
    db,
    root,
    tree,
    remote,
    git,
    tracker,
    key,
    version,
    branch,
    host,
    pull,
    actions,
    reviews,
    preview,
  };
}

test("review commits only the dedicated worktree, publishes once, and moves to Done after GitHub confirms main", async (t) => {
  const { tracker, key, reviews, actions, root, tree, remote, git, preview } = setup(t);
  const input = await preview();
  assert.equal(git(tree, "diff", "--cached", "--name-only"), "");
  assert.match(input.body, /new file.txt/);
  const submits = await Promise.allSettled([
    reviews.approve(tracker, input),
    reviews.approve(tracker, input),
  ]);
  assert.equal(submits.filter((s) => s.status === "fulfilled").length, 1);
  assert.deepEqual(actions, ["push", "create", "merge"]);
  assert.equal(git(root, "log", "-1", "--format=%s"), "Initial");
  assert.match(git(root, "diff"), /private local work/);
  assert.equal(git(remote, "show", "main:README.md"), "changed by AI");
  assert.equal(git(remote, "show", "main:new file.txt"), "new");
  assert.equal(tracker.get(key).status, "Done");
  assert.equal(tracker.get(key).prStatus, "Merged");
  assert.equal(tracker.get(key).prNumber, 42);
  assert.equal(tracker.links("KES")[0].sha, git(remote, "rev-parse", "main"));
  assert.ok(
    tracker
      .state()
      .alerts.some((a) => a.message.includes("moved to done") || a.message.includes("Moved to Done")),
  );
  await reviews.poll();
  await assert.rejects(reviews.approve(tracker, input));
  assert.equal(actions.length, 3);
});

test("checks and approvals survive a worker restart and block premature completion", async (t) => {
  const { tracker, key, reviews, pull, actions, host, db, preview } = setup(t);
  pull.statusCheckRollup = [{ status: "IN_PROGRESS" }];
  const issue = await reviews.approve(tracker, await preview());
  assert.equal(issue.status, "In review");
  assert.equal(issue.prStatus, "Waiting");
  assert.throws(
    () => tracker.update({ key, version: issue.version, changes: { status: "Done" } }),
    /pending merge/,
  );
  assert.throws(() => tracker.projectAction("KES", "delete"), /pause/);
  pull.statusCheckRollup = [{ conclusion: "SUCCESS" }];
  pull.reviewDecision = "REVIEW_REQUIRED";
  const resumed = new Reviews(db, host);
  await resumed.poll();
  assert.match(tracker.get(key).prMessage ?? "", /approvals/);
  assert.deepEqual(actions, ["push", "create"]);
  pull.reviewDecision = "APPROVED";
  await Promise.all([resumed.poll(), reviews.poll()]);
  assert.deepEqual(actions, ["push", "create", "merge"]);
  assert.equal(tracker.get(key).status, "Done");
});

test("failed checks, pausing and changed heads never merge, retries reuse the PR", async (t) => {
  const { tracker, key, reviews, pull, actions, preview } = setup(t);
  pull.statusCheckRollup = [{ conclusion: "FAILURE" }];
  assert.equal((await reviews.approve(tracker, await preview())).prStatus, "Needs attention");
  pull.statusCheckRollup = [{ state: "PENDING" }];
  await reviews.approve(tracker, await preview());
  reviews.pause(tracker, key);
  pull.statusCheckRollup = [];
  await reviews.poll();
  assert.deepEqual(actions, ["push", "create"]);
  pull.mergeStateStatus = "UNKNOWN";
  await reviews.approve(tracker, await preview());
  pull.mergeStateStatus = "CLEAN";
  pull.headRefOid = "f".repeat(40);
  await reviews.poll();
  assert.equal(tracker.get(key).status, "In review");
  assert.match(tracker.get(key).prMessage ?? "", /differs/);
  assert.deepEqual(actions, ["push", "create"]);
});

test("stale files, mismatched origins, credential files and agent approval fail closed", async (t) => {
  const { tracker, key, version, db, root, git, reviews, tree, actions, preview } = setup(t);
  const input = await preview();
  await assert.rejects(reviews.preview(new Tracker(db, "hld", "AI"), key, version), /completed T3/);
  writeFileSync(join(tree, "new file.txt"), "changed since preview");
  assert.equal((await reviews.approve(tracker, input)).prStatus, "Needs attention");
  assert.equal(git(tree, "rev-parse", "HEAD"), input.head);
  writeFileSync(join(tree, ".env"), "example");
  await assert.rejects(preview(), /credential file/);
  git(root, "remote", "set-url", "--push", "origin", "https://github.com/example/other.git");
  await assert.rejects(preview(), /matching GitHub/);
  assert.deepEqual(actions, []);
});
test("a failed GitHub POST preserves an edited draft and recovers the exact commit after a rename", async (t) => {
  const { tracker, key, reviews, host, actions, preview } = setup(t);
  const input = await preview();
  input.body = "Edited PR text";
  host.create = async () => {
    throw new Error("GitHub unreachable");
  };
  await reviews.approve(tracker, input);
  assert.equal(tracker.get(key).prStatus, "Needs attention");
  const retried = await preview();
  assert.equal(retried.body, input.body);
  assert.equal(retried.repo, "example/renamed");
  assert.equal(retried.tree, input.tree);
  host.find = async () => await host.read("example/renamed", 42);
  await reviews.approve(tracker, retried);
  assert.deepEqual(actions, ["push", "merge"]);
  assert.equal(tracker.get(key).status, "Done");
});

test("diff matches the exact review tree and rejects stale previews", async (t) => {
  const { reviews, tracker, tree, preview, git } = setup(t);
  const request = { ...(await preview()), type: "review" as const };
  const diff = await reviews.diff(tracker, request);
  assert.equal(diff.target, request.tree);
  assert.match(diff.files.find((file) => file.path === "new file.txt")?.patch ?? "", /\+new/);
  assert.equal(git(tree, "diff", "--cached", "--name-only"), "");
  writeFileSync(join(tree, "new file.txt"), "later");
  await assert.rejects(reviews.diff(tracker, request), /Reload the review/);
});
