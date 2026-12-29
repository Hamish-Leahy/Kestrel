import { execFile } from "node:child_process";
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { join, sep } from "node:path";
import { promisify } from "node:util";
import { type Worktree, worktreeRemoval } from "../shared/model";
import { git, repoRoot } from "./git";
import { Problem, type Tracker } from "./tracker";

const exec = promisify(execFile);

async function inventory(tracker: Tracker, project: string) {
  const root = await repoRoot(tracker.project(project).path ?? "");
  const listing = await git(root, "worktree", "list", "--porcelain", "-z");
  const trees = listing
    .split("\0\0")
    .filter(Boolean)
    .map((record, index) => {
      const [directory, ...fields] = record.split("\0");
      const field = (name: string) =>
        fields.find((f) => f.startsWith(`${name} `))?.slice(name.length + 1) ?? "";
      const path = directory.slice("worktree ".length);
      const tree: Worktree = {
        project,
        path,
        head: field("HEAD"),
        branch: field("branch").replace(/^refs\/heads\//, ""),
        identity: "",
        bytes: null,
        activity: null,
        protection:
          index === 0
            ? "Main worktree"
            : path === root
              ? "Connected repository"
              : fields.some((f) => /^locked( |$)/.test(f))
                ? "Locked"
                : fields.some((f) => /^prunable( |$)/.test(f))
                  ? "Missing or stale registration"
                  : "",
      };
      return tree;
    });
  const common = await git(root, "rev-parse", "--path-format=absolute", "--git-common-dir");
  return { root, trees, common };
}

function inUse(tracker: Tracker, tree: Worktree, now = Date.now()) {
  const projects = tracker.db.prepare("SELECT path FROM projects WHERE path IS NOT NULL").all();
  if (projects.some(({ path }) => path === tree.path || String(path).startsWith(tree.path + sep)))
    return "Connected repository";
  if (
    tracker.db
      .prepare(`SELECT 1 FROM resolution_sessions s JOIN issues i ON i.key=s.key
    WHERE s.branch=? AND (i.status NOT IN ('Done','Canceled') OR s.status NOT IN ('completed','Stopped','Failed'))`)
      .get(tree.branch)
  )
    return "Linked T3 session";
  if (
    tracker.db
      .prepare("SELECT 1 FROM pull_requests WHERE branch=? AND status IN ('Publishing','Waiting')")
      .get(tree.branch)
  )
    return "Review in progress";
  if (
    tracker.db
      .prepare(
        "SELECT 1 FROM factory_runs WHERE (branch=? OR worktreePath=?) AND (status IN ('queued','leased','running','retry_wait') OR leaseUntil>?)",
      )
      .get(tree.branch, tree.path, now)
  )
    return "Active factory run";
  return "";
}

async function inspect(tracker: Tracker, common: string, tree: Worktree, now = Date.now()) {
  try {
    if ((await repoRoot(tree.path)) !== tree.path) return "Indirect path";
    if (common !== (await git(tree.path, "rev-parse", "--path-format=absolute", "--git-common-dir")))
      return "Different repository";
    const dir = await git(tree.path, "rev-parse", "--absolute-git-dir");
    const info = await stat(tree.path);
    const head = await stat(join(dir, "HEAD"));
    tree.identity = [info.dev, info.ino, info.birthtimeMs, head.mtimeMs].join("-");
    const log = await stat(join(dir, "logs", "HEAD")).catch(() => null);
    tree.activity = Math.max(info.mtimeMs, head.mtimeMs, log?.mtimeMs ?? 0);
    if (tree.protection) return tree.protection;
    if (!tree.branch) return "Detached HEAD";
    if (!tree.head || /^0+$/.test(tree.head)) return "No commit";
    if ((await realpath(join(dir, "..", ".."))) !== common) return "Unknown Git directory";
    const backlink = await readFile(join(dir, "gitdir"), "utf8");
    if (backlink.trimEnd() !== join(tree.path, ".git")) return "Mismatched Git directory";
    const operations = [
      "index.lock",
      "MERGE_HEAD",
      "CHERRY_PICK_HEAD",
      "REVERT_HEAD",
      "BISECT_START",
      "rebase-apply",
      "rebase-merge",
      "sequencer",
    ];
    if ((await readdir(dir)).some((name) => operations.includes(name)))
      return "Git operation in progress";
    const flags = await git(tree.path, "ls-files", "-v", "-z");
    if (flags.split("\0").some((f) => /^[a-zS]/.test(f))) return "Hidden index entries";
    const status = await git(
      tree.path,
      "-c",
      "core.untrackedCache=false",
      "status",
      "--porcelain",
      "-z",
      "--untracked-files=all",
      "--ignored",
      "--ignore-submodules=none",
    );
    if (status) return "Local changes, untracked or ignored files";
    return inUse(tracker, tree, now);
  } catch {
    return tree.protection || "Unable to verify checkout";
  }
}

export async function worktrees(tracker: Tracker, project: string, now = Date.now()) {
  const { common, trees } = await inventory(tracker, project);
  async function measure(tree: Worktree) {
    tree.protection = await inspect(tracker, common, tree, now);
    if (!tree.identity) return;
    try {
      const { stdout } = await exec("du", ["-skx", tree.path], { timeout: 30000 });
      tree.bytes = Number.parseInt(stdout, 10) * 1024;
    } catch {
      tree.protection ||= "Disk usage unavailable";
    }
  }
  // Limit concurrent Git and disk scans for repositories with many checkouts.
  for (let i = 0; i < trees.length; i += 4) await Promise.all(trees.slice(i, i + 4).map(measure));
  return trees;
}

export async function removeWorktree(tracker: Tracker, input: unknown, now = Date.now()) {
  const expected = worktreeRemoval.parse(input);
  const { root, trees, common } = await inventory(tracker, expected.project);
  const tree = trees.find((t) => t.path === expected.path);
  if (
    !tree ||
    tree.branch !== expected.branch ||
    tree.head !== expected.head ||
    (await inspect(tracker, common, tree, now)) ||
    tree.identity !== expected.identity ||
    tracker.project(expected.project).path !== root
  )
    throw new Problem("Worktree changed or is protected. Refresh and review it again.", 409);
  try {
    await git(root, "worktree", "remove", "--", tree.path);
  } catch {
    throw new Problem("Git could not remove this worktree. Refresh and check its status.", 409);
  }
  return { ok: true };
}
