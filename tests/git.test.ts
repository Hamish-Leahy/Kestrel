import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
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
import { repositories } from "../src/server/git";
import { openDatabase } from "../src/server/storage";
import { Tracker } from "../src/server/tracker";
import { addTeam } from "./team";

const realGit = execFileSync("which", ["git"]).toString().trim();

function setup(t: TestContext) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "kestrel-git-")));
  const db = openDatabase(join(dir, "state.sqlite"));
  addTeam(db);
  const tracker = new Tracker(db, "team");
  tracker.clearExamples();
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  function repo(name: string) {
    const root = join(dir, name);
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
  return { tracker, dir, repo, fakeGit };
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
