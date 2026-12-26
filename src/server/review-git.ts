import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Approval, Issue, ReviewPlan, Session } from "../shared/model";
import { truncate, truncateMarkdown } from "../shared/text";
import { repoRoot } from "./git";
import { checkSecrets } from "./secrets";
import { githubOrigin } from "./sync";
import { Problem } from "./tracker";

// All arguments, including PR titles, are passed literally. PR bodies travel on stdin.
export function command(
  program: "git" | "gh",
  args: string[],
  cwd?: string,
  input?: string,
  index?: string,
) {
  return new Promise<string>((resolve, reject) => {
    const processEnv = {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GH_PROMPT_DISABLED: "1",
      GH_NO_UPDATE_NOTIFIER: "1",
      GH_HOST: "github.com",
      ...(index ? { GIT_INDEX_FILE: index } : {}),
    };
    const child = execFile(
      program,
      args,
      { cwd, env: processEnv, timeout: 45000, maxBuffer: 8 * 1024 * 1024 },
      (err, out, stderr) => {
        if (!err) return resolve(out.trimEnd());
        const explanation = stderr
          .trim()
          .replace(/https?:\/\/[^/\s]+@/gi, "https://")
          .slice(-420);
        reject(
          new Problem(
            explanation ||
              (program === "gh"
                ? "Check GitHub CLI access and sign-in."
                : "Git could not complete this operation. Check the worktree and Git credentials."),
          ),
        );
      },
    );
    child.stdin?.on("error", () => {});
    child.stdin?.end(input ?? "");
  });
}
const local = (root: string, ...args: string[]) =>
  command("git", ["--no-pager", "-c", "core.fsmonitor=false", ...args], root);
const remote = (root: string, ...args: string[]) =>
  local(
    root,
    "-c",
    "credential.https://github.com.helper=",
    "-c",
    "credential.https://github.com.helper=!gh auth git-credential",
    ...args,
  );
const origin = async (root: string) => {
  const repo = githubOrigin(await local(root, "remote", "get-url", "origin").catch(() => ""));
  if (
    !repo ||
    githubOrigin(await local(root, "remote", "get-url", "--push", "--all", "origin")) !== repo ||
    (await local(root, "config", "--bool", "remote.origin.mirror").catch(() => "")) === "true"
  )
    throw new Problem("A single matching GitHub fetch and push origin is required.");
  return repo;
};
// Populate only the object database. Do not advance origin/main, FETCH_HEAD or any worktree.
export async function fetchObjects(root: string, repo: string, commits: string[]) {
  const types = await command(
    "git",
    ["cat-file", "--batch-check=%(objecttype)"],
    root,
    `${commits.join("\n")}\n`,
  );
  const found = types.split("\n");
  const missing = commits.filter((_, index) => found[index] !== "commit");
  if (!missing.length) return;
  if ((await origin(root)) !== repo) throw new Problem("The origin changed. Reload the review.");
  await remote(
    root,
    "fetch",
    "--no-write-fetch-head",
    "--no-tags",
    "--no-prune",
    "--no-recurse-submodules",
    "--refmap=",
    "origin",
    ...missing,
  );
}
const sensitive =
  /(?:^|\/)(?:\.env(?:\..*)?|\.npmrc|\.netrc|credentials\.json|id_(?:rsa|ed25519)|[^/]+\.(?:pem|p12|pfx|key))$/i;
export async function inspectChanges(root: string, issue: Issue, current: Session) {
  root = await repoRoot(root);
  const branch = current.branch;
  if (
    !branch.startsWith(`kestrel/${issue.key.toLowerCase()}-`) ||
    !/^kestrel\/[a-z0-9]+-\d+-[a-f0-9]{8}$/.test(branch)
  )
    throw new Problem("This session has no dedicated Kestrel branch.");
  const repo = await origin(root);
  const ref = `refs/heads/${branch}`;
  const head = await local(root, "rev-parse", "--verify", ref).catch(() => "");
  if (!head) throw new Problem("The linked T3 branch is missing. Restore the branch to review it.");
  const worktree = await local(root, "for-each-ref", "--format=%(worktreepath)", ref);
  const base = await local(root, "merge-base", "refs/remotes/origin/main", head).catch(() => "");
  if (!base) throw new Problem("Fetch origin/main first. Only main can be targeted.");
  let tree = await local(root, "rev-parse", `${head}^{tree}`);
  const dirty =
    !!worktree && !!(await local(worktree, "status", "--porcelain", "-z", "--untracked-files=all"));
  if (
    worktree &&
    (worktree === root ||
      (await local(worktree, "symbolic-ref", "HEAD")) !== ref ||
      (await origin(worktree)) !== repo)
  )
    throw new Problem("The session needs its own linked worktree with the same GitHub origin.");
  if (
    worktree &&
    ((dirty && (await local(worktree, "ls-files", "-u"))) ||
      (await local(worktree, "rev-parse", "-q", "--verify", "MERGE_HEAD").catch(() => "")))
  )
    throw new Problem("Finish resolving the worktree merge first.");
  if (dirty) {
    // Model the exact commit without changing the worktree's real staging area.
    const tmp = await mkdtemp(join(tmpdir(), "kestrel-index-"));
    try {
      const index = (...args: string[]) =>
        command("git", ["-c", "core.fsmonitor=false", ...args], worktree, undefined, join(tmp, "index"));
      await index("read-tree", head);
      await index("add", "--all");
      tree = await index("write-tree");
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }
  const files = (await local(root, "diff", "--no-renames", "--name-only", "-z", base, tree))
    .split("\0")
    .filter(Boolean);
  if (!files.length) throw new Problem("There are no changes to merge into origin/main.");
  if (files.some((f) => sensitive.test(f) && !/\.env\.(?:example|sample|template)$/.test(f)))
    throw new Problem(
      "The changes include a potential credential file. Review and remove it before publishing.",
    );
  await checkSecrets(root, base, tree);
  const stats = (await local(root, "diff", "--shortstat", base, tree)).trim();
  return { root, worktree, dirty, originRepo: repo, repo, branch, head, tree, base, files, stats };
}
export type Snapshot = Awaited<ReturnType<typeof inspectChanges>>;
function fileList(files: string[], max: number) {
  const lines = files.map((f) => `- \`${f.replaceAll("`", "")}\``);
  const all = lines.join("\n");
  if (all.length <= max) return all;
  let count = 0;
  // Leave room for the note.
  for (let size = 40; count < lines.length; count++) {
    size += lines[count].length + 1;
    if (size > max) break;
  }
  const rest = files.length - count;
  return [...lines.slice(0, count), `- and ${rest} more ${rest === 1 ? "file" : "files"}`].join("\n");
}
export function planFor(snapshot: Snapshot, issue: Issue, report: string): ReviewPlan {
  const { repo, branch, head, tree, base, files, stats } = snapshot;
  const title = truncate(`${issue.key} · ${issue.title}`.replace(/[\r\n]+/g, " "), 250);
  const body = [
    "## Issue",
    issue.source
      ? `[${issue.key} · GitHub #${issue.source.split("/").at(-1)}](https://github.com/${repo}/issues/${issue.source.split("/").at(-1)})`
      : issue.key,
    truncateMarkdown(issue.description.trim(), 26000) || issue.title,
    report && "## Implementation and validation (T3 Code)",
    report,
    "## Changes",
    stats,
    fileList(files, 10000),
    "## Review",
    [
      `- Human reviewer: ${issue.reviewer}`,
      "- Agent: T3 Code",
      `- Priority: ${issue.priority}`,
      issue.labels.length && `- Labels: ${issue.labels.join(", ")}`,
      `- Branch: \`${branch}\` → \`main\``,
    ]
      .filter(Boolean)
      .join("\n"),
  ]
    .filter(Boolean)
    .join("\n\n");
  return { repo, branch, head, tree, base, files, stats, title, body };
}
export function checkSnapshot(s: Snapshot, approval: Omit<Approval, "title" | "body">) {
  const { repo, branch, head, tree, base } = s;
  if (
    repo !== approval.repo ||
    branch !== approval.branch ||
    head !== approval.head ||
    tree !== approval.tree ||
    base !== approval.base
  )
    throw new Problem(
      "The branch or files changed since you opened the review. Refresh and check the new changes.",
      409,
    );
}
export async function commitChanges(s: Snapshot, approval: Approval) {
  checkSnapshot(s, approval);
  const { branch, head, tree, dirty, root, worktree } = s;
  if (!dirty) return head;
  if (
    (await local(worktree, "branch", "--show-current")) !== branch ||
    (await local(worktree, "rev-parse", "HEAD")) !== head
  )
    throw new Problem("The checked-out branch changed. Review again.");
  await local(worktree, "add", "--all");
  if ((await local(worktree, "write-tree")) !== tree)
    throw new Problem("The files changed while staging. Review again.");
  await local(worktree, "commit", "-m", approval.title);
  const sha = await local(root, "rev-parse", `refs/heads/${branch}`);
  if ((await local(root, "show", "-s", "--format=%P %T", sha)) !== `${head} ${tree}`)
    throw new Problem("The commit differs from the reviewed files. Check the worktree before pushing.");
  return sha;
}
export async function pushBranch(root: string, repo: string, branch: string, sha: string) {
  if ((await origin(root)) !== repo) throw new Problem("The origin changed. Review again.");
  await remote(
    root,
    "push",
    "--no-follow-tags",
    "--recurse-submodules=no",
    "origin",
    `${sha}:refs/heads/${branch}`,
  );
}
