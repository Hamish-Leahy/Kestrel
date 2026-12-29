import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { conflictReport } from "../src/server/conflicts";
import { Reviews } from "../src/server/reviews";
import { secretIn } from "../src/server/secrets";
import { openDatabase } from "../src/server/storage";
import { refreshSession, resolveConflicts, reviewReport, session } from "../src/server/t3";
import { Tracker } from "../src/server/tracker";
import { approval, createIssue, deconflict } from "../src/shared/model";
import { addTeam, dropFactory, dropSearch } from "./team";

function setup(t: TestContext) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "kestrel-review-")));
  const db = openDatabase(join(dir, "db.sqlite"));
  addTeam(db);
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
  const tracker = new Tracker(db, "team");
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
    baseRefOid: git(root, "rev-parse", "main"),
    isCrossRepository: false,
    isDraft: false,
    mergeStateStatus: "CLEAN",
    reviewDecision: "",
    statusCheckRollup: [{ conclusion: "SUCCESS" }],
  };
  const host: Host = {
    conflicts: (s, number, main) =>
      conflictReport(
        s,
        number,
        main,
        async () => [],
        async () => {},
      ),
    resolve: async () => assert.fail("Unexpected T3 request"),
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
  await assert.rejects(reviews.preview(new Tracker(db, "team", "AI"), key, version), /completed T3/);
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

async function conflicted(t: TestContext) {
  const ctx = setup(t);
  const { git, root, key, reviews, tracker, pull, host, version, actions } = ctx;
  const original = pull.baseRefOid;
  const peer = join(root, "..", "Peer");
  git(root, "worktree", "add", "-q", "--detach", peer, original);
  function commit(base: string, file: string, text: string) {
    git(peer, "switch", "--detach", "-q", base);
    writeFileSync(join(peer, file), text);
    git(peer, "add", "--", file);
    git(peer, "commit", "-qm", "Peer change");
    return git(peer, "rev-parse", "HEAD");
  }
  const merged = commit(original, "README.md", "landed on main\n");
  const main = commit(merged, "other.txt", "unrelated\n");
  const collision = commit(original, "new file.txt", "other PR\n");
  const inherited = commit(main, "notes.txt", "inherits conflicting main\n");
  pull.baseRefOid = main;
  pull.mergeStateStatus = "DIRTY";
  const initial = await ctx.preview();
  const issue = await reviews.approve(tracker, initial);
  assert.equal(issue.prStatus, "Needs attention");
  assert.match(issue.prMessage ?? "", /merge conflicts/);
  const files = (number: number, sha: string, merged = false) => ({
    number,
    title: `PR ${number} $(untrusted)`,
    headRefOid: sha,
    baseRefName: "main",
    state: merged ? ("MERGED" as const) : ("OPEN" as const),
    mergeCommit: merged ? { oid: sha } : null,
  });
  host.conflicts = (s, n, m) =>
    conflictReport(
      s,
      n,
      m,
      async (repo, state) => {
        assert.equal(repo, "example/renamed");
        return state === "open"
          ? [
              files(42, collision),
              files(43, collision),
              files(44, inherited),
              { ...files(45, collision), baseRefName: "release" },
            ]
          : [files(40, merged, true), files(41, main, true), files(39, original, true)];
      },
      async () => {},
    );
  const plan = await reviews.preview(tracker, key, version);
  const { repo, branch, tree, base, head } = plan;
  const input = deconflict.parse({
    key,
    version,
    number: 42,
    repo,
    branch,
    tree,
    base,
    head,
    main,
    peers: plan.conflict?.peers,
  });
  const prompts: string[] = [];
  host.resolve = (current, request, conflict) =>
    resolveConflicts(current, request, conflict, async (args, text) => {
      if (args[1] === "show")
        return JSON.stringify({ thread: { threadId: current.thread, branch, status: "completed" } });
      assert.deepEqual(args, ["thread", "send", "mcp:example", "-"]);
      actions.push("send");
      prompts.push(text ?? "");
      return "sent";
    });
  return { ...ctx, input, initial, prompts, plan, original, collision, merged };
}

test("Git attributes conflicts to the introducing merge and open PR, excluding inherited conflicts and other bases", async (t) => {
  const {
    tracker,
    key,
    version,
    reviews,
    plan,
    git,
    root,
    tree,
    original,
    actions,
    host,
    collision,
    merged,
  } = await conflicted(t);
  assert.deepEqual(plan.conflict?.files, ["README.md"]);
  assert.equal(plan.conflict?.partial, false);
  assert.deepEqual(plan.conflict?.pulls, [
    { number: 43, state: "OPEN", sha: collision, title: "PR 43 $(untrusted)", files: ["new file.txt"] },
    { number: 40, state: "MERGED", sha: merged, title: "PR 40 $(untrusted)", files: ["README.md"] },
  ]);
  assert.equal(git(root, "rev-parse", "origin/main"), original);
  assert.match(git(root, "diff"), /private local work/);
  assert.equal(git(tree, "status", "--porcelain"), "");
  assert.deepEqual(actions, ["push", "create"]);
  host.conflicts = (s, n, m) =>
    conflictReport(
      s,
      n,
      m,
      async () => {
        throw new Error("offline");
      },
      async () => {},
    );
  const partial = (await reviews.preview(tracker, key, version)).conflict;
  assert.ok(partial?.partial);
  assert.deepEqual(partial.files, ["README.md"]);
  assert.deepEqual(partial.pulls, []);
});

test("deconfliction sends once to the existing thread, then requires fresh human review on the same PR", async (t) => {
  const {
    key,
    tracker,
    reviews,
    input,
    prompts,
    actions,
    git,
    tree,
    root,
    remote,
    branch,
    initial,
    pull,
    preview,
  } = await conflicted(t);
  let finishPoll!: (value: string) => void;
  const oldPoll = refreshSession(
    tracker,
    key,
    () =>
      new Promise((resolve) => {
        finishPoll = resolve;
      }),
  );
  const attempts = await Promise.allSettled([
    reviews.deconflict(tracker, input),
    reviews.deconflict(tracker, input),
  ]);
  assert.equal(attempts.filter((r) => r.status === "fulfilled").length, 1);
  const completed = JSON.stringify({ thread: { threadId: "mcp:example", branch, status: "completed" } });
  finishPoll(completed);
  await oldPoll;
  assert.equal(tracker.get(key).status, "In progress");
  assert.equal(tracker.get(key).prStatus, "Resolving");
  assert.equal(session(tracker, key)?.status, "running");
  assert.equal(session(tracker, key)?.thread, "mcp:example");
  assert.equal(tracker.state().alerts.length, 0);
  assert.equal(prompts.length, 1);
  for (const detail of [
    branch,
    input.head,
    input.main,
    "PR #42",
    "README.md",
    '"number":43',
    "Do not push",
  ])
    assert.ok(prompts[0].includes(detail), detail);
  assert.doesNotMatch(prompts[0], /untrusted\)/);
  await reviews.poll();
  await assert.rejects(reviews.approve(tracker, initial));
  assert.deepEqual(actions, ["push", "create", "send"]);
  // Simulate T3 completing a non-rewriting local merge and reporting completion.
  git(root, "update-ref", "refs/remotes/origin/main", input.main);
  assert.throws(() => git(tree, "merge", "--no-edit", "origin/main"));
  writeFileSync(join(tree, "README.md"), "combined change\n");
  git(tree, "add", "README.md");
  git(tree, "commit", "-qm", "Resolve merge conflict");
  await refreshSession(tracker, key, async () => completed);
  assert.equal(tracker.get(key).status, "In review");
  assert.equal(tracker.get(key).prStatus, "Needs attention");
  assert.equal(tracker.get(key).prNumber, 42);
  assert.equal(tracker.get(key).reviewer, "Reviewer");
  assert.equal(tracker.state().alerts.length, 1);
  await reviews.poll();
  assert.equal(git(remote, "rev-parse", branch), input.head);
  assert.deepEqual(actions, ["push", "create", "send"]);
  await assert.rejects(reviews.approve(tracker, initial));
  const next = await reviews.preview(tracker, key, tracker.get(key).version);
  assert.equal(next.conflict, undefined);
  assert.equal(next.base, input.main);
  assert.notEqual(next.head, input.head);
  assert.ok(!next.files.includes("other.txt"));
  pull.mergeStateStatus = "CLEAN";
  await reviews.approve(tracker, await preview());
  assert.deepEqual(actions, ["push", "create", "send", "push", "merge"]);
  assert.equal(tracker.get(key).status, "Done");
});

test("deconfliction rejects stale or unsafe requests and releases the reservation on T3 failure", async (t) => {
  const { db, key, version, tracker, reviews, host, input, tree, pull, actions } = await conflicted(t);
  await assert.rejects(reviews.deconflict(new Tracker(db, "team", "AI"), input), /completed T3/);
  assert.throws(() => deconflict.parse({ ...input, prompt: "extra" }));
  await assert.rejects(
    reviews.deconflict(tracker, { ...input, version: version + 1 }),
    /review changed/,
  );
  await assert.rejects(
    reviews.deconflict(tracker, { ...input, tree: "b".repeat(40) }),
    /branch or files/,
  );
  await assert.rejects(
    reviews.deconflict(tracker, { ...input, main: "b".repeat(40) }),
    /conflict changed/,
  );
  pull.mergeStateStatus = "CLEAN";
  assert.equal((await reviews.preview(tracker, key, version)).conflict, undefined);
  await assert.rejects(reviews.deconflict(tracker, input), /conflict changed/);
  pull.mergeStateStatus = "DIRTY";
  pull.headRefOid = "b".repeat(40);
  await assert.rejects(reviews.deconflict(tracker, input), /differs/);
  pull.headRefOid = input.head;
  db.prepare("UPDATE settings SET options=?").run(JSON.stringify({ t3Enabled: false }));
  await assert.rejects(reviews.deconflict(tracker, input), /Enable T3/);
  db.prepare("UPDATE settings SET options='{}'").run();
  const send = host.resolve;
  host.resolve = async () => {
    assert.throws(() => tracker.update({ key, version, changes: { title: "race" } }), /T3 request/);
    throw new Error("T3 unavailable");
  };
  await assert.rejects(reviews.deconflict(tracker, input), /T3 unavailable/);
  assert.equal(tracker.get(key).status, "In review");
  assert.equal(tracker.get(key).prStatus, "Needs attention");
  assert.equal(session(tracker, key)?.status, "completed");
  host.resolve = (current, request, conflict) =>
    resolveConflicts(current, request, conflict, async () =>
      JSON.stringify({ thread: { threadId: current.thread, branch: "wrong", status: "completed" } }),
    );
  await assert.rejects(reviews.deconflict(tracker, input), /session changed/);
  host.resolve = send;
  writeFileSync(join(tree, "local.txt"), "unpublished\n");
  const local = await reviews.preview(tracker, key, version);
  assert.match(local.conflict?.blocked ?? "", /worktree changes/);
  await assert.rejects(reviews.deconflict(tracker, { ...input, tree: local.tree }), /worktree changes/);
  assert.deepEqual(actions, ["push", "create"]);
});

test("both conflicting tickets stay In progress across polls and restart, then return to separate reviewers", async (t) => {
  const { db, tracker, key, version, input, reviews, collision, merged, actions, host, prompts, root } =
    await conflicted(t);
  function link(number: number, sha: string, repo = input.repo, merged = false) {
    const item = tracker.create(
      createIssue.parse({
        title: `Peer PR #${number}`,
        project: "KES",
        status: merged ? "Done" : "In review",
        assignee: "AI",
        reviewer: "Second reviewer",
      }),
    );
    const branch = `kestrel/${item.key.toLowerCase()}-11111111`;
    db.prepare(
      "INSERT INTO resolution_sessions(key,thread,status,branch,started) VALUES(?,?,'completed',?,?)",
    ).run(item.key, `mcp:${item.key}`, branch, new Date().toISOString());
    db.prepare(
      "INSERT INTO pull_requests(key,repo,branch,number,sha,status,message) VALUES(?,?,?,?,?,?,'Previous state')",
    ).run(item.key, repo, branch, number, sha, merged ? "Merged" : "Waiting");
    return item;
  }
  const second = link(43, collision);
  const unrelated = link(43, collision, "another/repo");
  const done = link(40, merged, input.repo, true);
  const plan = await reviews.preview(tracker, key, version);
  assert.deepEqual(plan.conflict?.peers, [
    { key: second.key, version: second.version, number: 43, head: collision },
  ]);
  await assert.rejects(reviews.deconflict(tracker, input), /affected issues changed/);
  const group = { ...input, peers: plan.conflict.peers };
  const send = host.resolve;
  host.resolve = async () => {
    throw new Error("offline");
  };
  await assert.rejects(reviews.deconflict(tracker, group), /offline/);
  assert.equal(tracker.get(second.key).prStatus, "Waiting");
  assert.equal(tracker.get(second.key).status, "In review");
  assert.equal(db.prepare("SELECT sum(lease) AS leases FROM pull_requests").get()?.leases, 0);
  host.resolve = send;
  const old = session(tracker, second.key);
  const originalPeer = JSON.stringify({ thread: { threadId: old?.thread, status: "completed" } });
  let release!: (text: string) => void;
  const pending = refreshSession(
    tracker,
    second.key,
    () =>
      new Promise((res) => {
        release = res;
      }),
  );
  await reviews.deconflict(tracker, group);
  release(originalPeer);
  await pending;
  assert.ok(prompts[0].includes(second.key));
  assert.ok(prompts[0].includes(collision));
  assert.equal(tracker.get(unrelated.key).prStatus, "Waiting");
  assert.equal(tracker.get(done.key).status, "Done");
  reviews.pause(tracker, unrelated.key);
  await reviews.poll();
  assert.deepEqual(actions, ["push", "create", "send"]);
  const reopened = openDatabase(join(root, "..", "db.sqlite"));
  t.after(() => reopened.close());
  const resumed = new Tracker(reopened, "team");
  await refreshSession(resumed, second.key, async () => originalPeer);
  for (const item of [input, second]) {
    const i = resumed.get(item.key);
    assert.equal(i.status, "In progress");
    assert.equal(i.version, item.version + 1);
    assert.equal(i.sessionStatus, "running");
    assert.equal(i.resolvingKey, key);
    assert.equal(i.prStatus, "Resolving");
    assert.match(resumed.detail(item.key).events.at(-1)?.body ?? "", /Moved to In progress/);
  }
  assert.deepEqual(session(resumed, second.key), old);
  await refreshSession(resumed, key, async () =>
    JSON.stringify({ thread: { threadId: "mcp:example", branch: input.branch, status: "completed" } }),
  );
  for (const item of [input, second]) {
    const i = resumed.get(item.key);
    assert.equal(i.status, "In review");
    assert.equal(i.prStatus, "Needs attention");
    assert.equal(i.version, item.version + 2);
    assert.equal(i.resolvingKey, null);
  }
  assert.equal(resumed.get(second.key).reviewer, "Second reviewer");
  assert.equal(resumed.get(key).reviewer, "Reviewer");
  assert.equal(resumed.state().alerts.length, 2);
  assert.deepEqual(session(resumed, second.key), old);
  await reviews.poll();
  assert.deepEqual(actions, ["push", "create", "send"]);
});

test("upgrading a version 5 tracker preserves the existing PR, review and T3 session", (t) => {
  const { root, db, tracker, key, branch, version } = setup(t);
  db.prepare(
    "INSERT INTO pull_requests(key,repo,branch,number,sha,status,message) VALUES(?,?,?,42,?,'Needs attention','Merge conflict')",
  ).run(key, "example/project", branch, "e".repeat(40));
  const before = tracker.get(key);
  db.exec(
    `${dropFactory} ${dropSearch} DROP TABLE plans; ALTER TABLE pull_requests DROP COLUMN resolvingKey; ALTER TABLE issues DROP COLUMN modelOverride; ALTER TABLE resolution_sessions DROP COLUMN model; PRAGMA user_version=5`,
  );
  const migrated = openDatabase(join(root, "..", "db.sqlite"));
  try {
    const restored = new Tracker(migrated, "team");
    assert.deepEqual(restored.get(key), before);
    assert.equal(restored.get(key).version, version);
    assert.equal(session(restored, key)?.branch, branch);
    assert.equal(migrated.prepare("PRAGMA user_version").get()?.user_version, 13);
    assert.deepEqual(migrated.prepare("PRAGMA foreign_key_check").all(), []);
  } finally {
    migrated.close();
  }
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

// Assembled at runtime so this file passes the check it tests.
const random = "q7Zt2LmX9vRb4KcW8nYd3HsJ6pFg5TaU1eQo";
const githubToken = `ghp_${random}`;

test("secrets in file contents block preview and publishing without revealing the value", async (t) => {
  const { db, tracker, key, version, reviews, tree, git, actions, preview } = setup(t);
  const input = await preview();
  const file = join(tree, "new file.txt");
  const blocks = async (place: string) => {
    for (const attempt of [preview, () => reviews.approve(tracker, input)])
      await assert.rejects(attempt(), (error: Error) => {
        assert.ok(error.message.includes(`GitHub token at ${place}.`), error.message);
        assert.ok(!error.message.includes(random));
        return true;
      });
  };
  // Uncommitted, below lines that resemble diff headers, with no final newline.
  writeFileSync(file, `one\r\n++ b/decoy.txt\n@@ -1 +90 @@\nkey ${githubToken}`);
  await blocks("new file.txt:4");
  git(tree, "add", ".");
  git(tree, "commit", "-qm", "Committed secret");
  await blocks("new file.txt:4");
  // Hidden from ordinary diffs, and larger than the command output limit.
  writeFileSync(join(tree, ".gitattributes"), "*.txt -diff\n");
  writeFileSync(file, `${"filler line\n".repeat(800_000)}${githubToken}\n`);
  await blocks("new file.txt:800001");
  assert.deepEqual(actions, []);
  assert.equal(tracker.get(key).version, version);
  assert.ok(!JSON.stringify(tracker.detail(key)).includes(random));
  assert.equal(db.prepare("SELECT count(*) AS n FROM pull_requests").get()?.n, 0);
  writeFileSync(file, "token = process.env.GITHUB_TOKEN\n");
  assert.ok((await preview()).tree);
});

test("removing an existing secret can be published", async (t) => {
  const { root, tree, git, preview, branch } = setup(t);
  writeFileSync(join(root, "README.md"), `${githubToken}\n`);
  git(root, "commit", "-qam", "Old secret");
  git(root, "update-ref", "refs/remotes/origin/main", "HEAD");
  git(tree, "reset", "-q", "--hard", "main");
  assert.equal(git(tree, "branch", "--show-current"), branch);
  writeFileSync(join(tree, "README.md"), "clean\n");
  assert.ok((await preview()).tree);
});

test("secret detection covers common formats and ignores references and placeholders", () => {
  const upper = random.toUpperCase().replace(/[^A-Z2-7]/g, "");
  for (const [kind, line] of [
    ["private key", `${"-".repeat(5)}BEGIN OPENSSH PRIVATE KEY-----`],
    ["private key", `key = "${"-".repeat(5)}BEGIN PRIVATE KEY-----\\nMII"`],
    ["GitHub token", `url = https://user:${githubToken}@github.com/a/b`],
    ["GitHub token", `github_pat_${random}${random}`],
    ["AWS access key", `id: AKIA${upper.slice(0, 16)}`],
    ["AWS secret key", `aws_secret_access_key = ${random.slice(0, 20)}/${random.slice(0, 19)}`],
    ["Google credential", `"AIza${random.slice(0, 35)}"`],
    ["Slack token", `xoxb-${random}`],
    ["Stripe key", `sk_live_${random}`],
    ["AI provider key", `sk-ant-${random}`],
    ["npm token", `//registry.npmjs.org/:_authToken=npm_${random}`],
    ["hard-coded credential", `const apiKey: string = "${random}";`],
    ["hard-coded credential", `"client_secret": "${random}",`],
    ["hard-coded credential", `SERVICE_TOKEN=${random}`],
    ["hard-coded credential", `Authorization: Bearer ${random}`],
    ["hard-coded credential", `token = "your-token-here-and-now", password = "${random}"`],
  ])
    assert.equal(secretIn(line), kind, line);
  for (const line of [
    `ghp_${"x".repeat(36)}`,
    "AKIAIOSFODNN7EXAMPLE",
    "const token = process.env.GITHUB_TOKEN_2024_V2;",
    "accessToken = await createAccessToken2024v2Request(input)",
    'tokenUrl: "https://example.com/oauth2/v2.0/token"',
    'password: "your-password-goes-here-1234"',
    'secretName: "kestrel-review-secret-2026-v2"',
    'tokenId: "123e4567-e89b-12d3-a456-426614174000"',
    `"integrity": "sha512-${random}${random}=="`,
    `const revision = "${"0123456789abcdef".repeat(2)}";`,
  ])
    assert.equal(secretIn(line), undefined, line);
});
