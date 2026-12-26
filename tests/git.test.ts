import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { clearGitCache, repositories } from "../src/server/git";
import { mcpServer } from "../src/server/mcp-tools";
import { openDatabase } from "../src/server/storage";
import { Tracker } from "../src/server/tracker";
import { createIssue } from "../src/shared/model";
import { addTeam } from "./team";

const realGit = execFileSync("which", ["git"]).toString().trim();

function setup(t: TestContext) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "kestrel-git-")));
  const db = openDatabase(join(dir, "state.sqlite"));
  addTeam(db);
  const tracker = new Tracker(db, "team");
  tracker.clearExamples();
  t.after(() => {
    clearGitCache();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  function repo(name: string) {
    const root = join(dir, name);
    mkdirSync(root, { recursive: true });
    const git = (...args: string[]) =>
      execFileSync(realGit, [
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
    writeFileSync(join(root, "README.md"), `${name}\n`);
    git("add", ".");
    git("commit", "-qm", `Initial ${name}`);
    return { git, root };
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
  function countGitCalls() {
    const log = join(dir, "git-calls.log");
    fakeGit(`#!/bin/sh
cmd=""
skip=0
for arg in "$@"; do
  if [ "$skip" = 1 ]; then
    skip=0
    continue
  fi
  case "$arg" in
    -c|-C) skip=1 ;;
    -*) ;;
    *)
      cmd="$arg"
      break
      ;;
  esac
done
printf '%s\\n' "$cmd" >> "${log}"
exec "${realGit}" "$@"
`);
    const read = () =>
      existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean) : [];
    const reset = () => {
      if (existsSync(log)) writeFileSync(log, "");
    };
    return { read, reset };
  }
  return { db, tracker, dir, repo, fakeGit, countGitCalls };
}

test("a failed git log still returns branch, status and branch refs", async (t) => {
  const { tracker, repo, fakeGit } = setup(t);
  const { root } = repo("partial");
  tracker.saveProject({ ...tracker.project("KES"), path: root }, true);
  fakeGit(`#!/bin/sh
for arg in "$@"; do
  if [ "$arg" = "log" ]; then
    echo "simulated log failure" >&2
    exit 1
  fi
done
exec "${realGit}" "$@"
`);
  const [result] = await repositories(tracker, "KES");
  assert.equal(result.branch, "main");
  assert.equal(result.dirty, 0);
  assert.equal(
    result.refs.some((ref) => ref.type === "branch" && ref.title === "main"),
    true,
  );
  assert.equal(
    result.refs.some((ref) => ref.type === "commit"),
    false,
  );
  assert.match(result.error ?? "", /Could not read recent commits/);
  assert.match(result.error ?? "", /Showing the Git data that could be read/);
});

test("connected projects are read concurrently", async (t) => {
  const { tracker, dir, repo, fakeGit } = setup(t);
  const keys = ["KES", "WEB", "INF"] as const;
  for (const key of keys) {
    const { root } = repo(key.toLowerCase());
    tracker.saveProject({ ...tracker.project(key), path: root }, true);
  }
  const log = join(dir, "overlap.log");
  fakeGit(`#!/bin/sh
repo=""
prev=""
branch=0
current=0
for arg in "$@"; do
  if [ "$prev" = "-C" ]; then repo="$arg"; fi
  if [ "$arg" = "branch" ]; then branch=1; fi
  if [ "$arg" = "--show-current" ]; then current=1; fi
  prev="$arg"
done
if [ "$branch" = 1 ] && [ "$current" = 1 ]; then
  printf 'start %s\\n' "$repo" >> "${log}"
  sleep 0.35
  printf 'end %s\\n' "$repo" >> "${log}"
fi
exec "${realGit}" "$@"
`);
  const results = await repositories(tracker);
  assert.deepEqual(
    results.map((item) => item.project),
    ["KES", "WEB", "INF"],
  );
  assert.equal(
    results.every((item) => item.branch === "main" && !item.error),
    true,
  );
  const events = readFileSync(log, "utf8")
    .trim()
    .split("\n")
    .map((line) => line.split(" "));
  const active = new Set<string>();
  let overlapped = false;
  for (const [kind, path] of events) {
    if (kind === "start") {
      active.add(path);
      if (active.size > 1) overlapped = true;
    } else active.delete(path);
  }
  assert.equal(overlapped, true);
});

test("caches Git activity while HEAD and working tree are unchanged and refreshes status on index change", async (t) => {
  const { tracker, repo, countGitCalls } = setup(t);
  const { git, root } = repo("cached");
  tracker.saveProject({ ...tracker.project("KES"), path: root }, true);
  const calls = countGitCalls();

  const [first] = await repositories(tracker, "KES");
  assert.equal(first.branch, "main");
  assert.equal(first.dirty, 0);
  assert.equal(first.refs.filter((r) => r.type === "commit").length, 1);
  assert.equal(calls.read().includes("log"), true);
  assert.equal(calls.read().includes("status"), true);

  calls.reset();
  const [second] = await repositories(tracker, "KES");
  assert.deepEqual(second, first);
  assert.deepEqual(calls.read(), []);

  // Creating and staging a file changes the index without changing HEAD: only git status reruns.
  writeFileSync(join(root, "staged.txt"), "hello\n");
  git("add", "staged.txt");
  calls.reset();
  const [afterStage] = await repositories(tracker, "KES");
  assert.equal(afterStage.dirty, 1);
  assert.deepEqual(calls.read(), ["status"]);

  calls.reset();
  const [cachedDirty] = await repositories(tracker, "KES");
  assert.equal(cachedDirty.dirty, 1);
  assert.deepEqual(calls.read(), []);

  // Unstaging and deleting restores clean state without rerunning git log.
  git("reset", "-q", "HEAD", "--", "staged.txt");
  rmSync(join(root, "staged.txt"));
  calls.reset();
  const [afterClean] = await repositories(tracker, "KES");
  assert.equal(afterClean.dirty, 0);
  assert.deepEqual(calls.read(), ["status"]);

  // Explicit refresh picks up unstaged in-place edits to tracked files.
  writeFileSync(join(root, "README.md"), "modified in place\n");
  calls.reset();
  const [forced] = await repositories(tracker, "KES", { refresh: true });
  assert.equal(forced.dirty, 1);
  assert.equal(calls.read().includes("status"), true);
});

test("never serves stale Git activity after commits, branch changes, packed refs, worktrees or link edits", async (t) => {
  const { tracker, dir, repo, countGitCalls } = setup(t);
  const { git, root } = repo("fresh");
  tracker.saveProject({ ...tracker.project("KES"), path: root }, true);
  const calls = countGitCalls();

  const [initial] = await repositories(tracker, "KES");
  assert.equal(initial.refs.filter((r) => r.type === "commit").length, 1);

  // Empty commit updates the branch ref without modifying the index.
  git("commit", "--allow-empty", "-qm", "Empty commit KES-1");
  const [afterEmpty] = await repositories(tracker, "KES");
  assert.equal(afterEmpty.refs.filter((r) => r.type === "commit").length, 2);
  assert.equal(
    afterEmpty.refs.some((r) => r.type === "commit" && r.title === "Empty commit KES-1"),
    true,
  );

  // Nested branch checkout updates current branch and branch list immediately.
  git("checkout", "-qb", "kestrel/kest-8");
  const [afterCheckout] = await repositories(tracker, "KES");
  assert.equal(afterCheckout.branch, "kestrel/kest-8");
  assert.equal(
    afterCheckout.refs.some((r) => r.type === "branch" && r.title === "kestrel/kest-8"),
    true,
  );

  // Detached HEAD is reflected immediately.
  git("checkout", "-q", "--detach", "HEAD");
  const [afterDetach] = await repositories(tracker, "KES");
  assert.equal(afterDetach.branch, "Detached HEAD");

  // Creating a branch without changing HEAD, packing refs, then deleting the packed branch.
  git("checkout", "-q", "main");
  git("branch", "feature/side");
  const [afterSide] = await repositories(tracker, "KES");
  assert.equal(
    afterSide.refs.some((r) => r.type === "branch" && r.title === "feature/side"),
    true,
  );
  git("pack-refs", "--all");
  const [afterPack] = await repositories(tracker, "KES");
  assert.equal(
    afterPack.refs.some((r) => r.type === "branch" && r.title === "feature/side"),
    true,
  );
  git("branch", "-qd", "feature/side");
  const [afterDeletePacked] = await repositories(tracker, "KES");
  assert.equal(
    afterDeletePacked.refs.some((r) => r.type === "branch" && r.title === "feature/side"),
    false,
  );

  // Commits made in a linked worktree update shared commonDir refs and invalidate the main checkout cache.
  const wtRoot = join(dir, "wt-side");
  git("worktree", "add", "-q", "-b", "wt/work", wtRoot);
  execFileSync(realGit, [
    "-c",
    "user.name=Tester",
    "-c",
    "user.email=test@example.com",
    "-c",
    "commit.gpgsign=false",
    "-C",
    wtRoot,
    "commit",
    "--allow-empty",
    "-qm",
    "Worktree commit",
  ]);
  const [afterWorktree] = await repositories(tracker, "KES");
  assert.equal(
    afterWorktree.refs.some((r) => r.type === "commit" && r.title === "Worktree commit"),
    true,
  );

  // Creating an issue and manually linking a commit updates matched keys from SQLite without rerunning Git.
  calls.reset();
  const issue = tracker.create(createIssue.parse({ project: "KES", title: "Track cache" }));
  const initialCommit = afterWorktree.refs.find(
    (r) => r.type === "commit" && r.title === "Initial fresh",
  );
  assert.ok(initialCommit);
  tracker.link(issue.key, initialCommit.id, false);
  const [afterLink] = await repositories(tracker, "KES");
  assert.deepEqual(calls.read(), []);
  assert.equal(
    afterLink.refs.filter((r) => r.type === "commit" && r.keys.includes(issue.key)).length,
    2,
  );

  // Changing gitLimit invalidates cached commit history.
  const space = tracker.spaces().find((s) => s.id === "team");
  assert.ok(space);
  tracker.configure(tracker.settings().name, space, { ...tracker.options(), gitLimit: 10 });
  calls.reset();
  await repositories(tracker, "KES");
  assert.equal(calls.read().includes("log"), true);
});

test("get_issue skips git status, serves cached history, and refreshes after a commit", async (t) => {
  const { db, tracker, repo, countGitCalls } = setup(t);
  const { git, root } = repo("mcp-repo");
  tracker.saveProject({ ...tracker.project("KES"), path: root }, true);
  const issue = tracker.create(createIssue.parse({ project: "KES", title: "Fast get_issue" }));
  git("commit", "--allow-empty", "-qm", `Start ${issue.key}`);
  const calls = countGitCalls();

  const server = mcpServer(db);
  const client = new Client({ name: "git-cache-test", version: "1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  t.after(async () => {
    await client.close();
    await server.close();
  });

  const first = await client.callTool({
    name: "get_issue",
    arguments: { workspace: "team", key: issue.key },
  });
  assert.equal(first.isError, undefined);
  const firstData = first.structuredContent as { git: { title: string }[] };
  assert.equal(firstData.git.length, 1);
  assert.equal(firstData.git[0].title, `Start ${issue.key}`);
  assert.equal(calls.read().includes("status"), false);
  assert.equal(calls.read().includes("log"), true);

  // Subsequent get_issue hits cache with zero git subprocesses.
  calls.reset();
  const second = await client.callTool({
    name: "get_issue",
    arguments: { workspace: "team", key: issue.key },
  });
  assert.equal(second.isError, undefined);
  assert.deepEqual(calls.read(), []);
  assert.equal((second.structuredContent as { git: unknown[] }).git.length, 1);

  // A new commit immediately refreshes get_issue output.
  git("commit", "--allow-empty", "-qm", `Finish ${issue.key}`);
  const third = await client.callTool({
    name: "get_issue",
    arguments: { workspace: "team", key: issue.key },
  });
  assert.equal(third.isError, undefined);
  const thirdData = third.structuredContent as { git: { title: string }[] };
  assert.equal(thirdData.git.length, 2);
  assert.equal(
    thirdData.git.some((ref) => ref.title === `Finish ${issue.key}`),
    true,
  );
});

test("transient git failures are not cached and concurrent reads coalesce", async (t) => {
  const { tracker, dir, repo, fakeGit } = setup(t);
  const { root } = repo("coalesce");
  tracker.saveProject({ ...tracker.project("KES"), path: root }, true);
  const failMarker = join(dir, "fail-once");
  const logCount = join(dir, "log-count");
  writeFileSync(failMarker, "1");
  fakeGit(`#!/bin/sh
for arg in "$@"; do
  if [ "$arg" = "log" ]; then
    printf 'log\\n' >> "${logCount}"
    if [ -f "${failMarker}" ]; then
      rm -f "${failMarker}"
      echo "transient failure" >&2
      exit 1
    fi
    sleep 0.15
  fi
done
exec "${realGit}" "$@"
`);

  const [failed] = await repositories(tracker, "KES");
  assert.match(failed.error ?? "", /Could not read recent commits/);

  // Retry after transient failure should succeed, and concurrent readers should share one git log call.
  writeFileSync(logCount, "");
  const [a, b] = await Promise.all([repositories(tracker, "KES"), repositories(tracker, "KES")]);
  assert.equal(a[0].error, undefined);
  assert.equal(b[0].error, undefined);
  assert.equal(a[0].refs.filter((r) => r.type === "commit").length, 1);
  assert.equal(b[0].refs.filter((r) => r.type === "commit").length, 1);
  assert.equal(readFileSync(logCount, "utf8").trim().split("\n").filter(Boolean).length, 1);
});
