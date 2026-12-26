import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { promisify } from "node:util";
import type { ChangeSet, DiffRequest, GitRef, Project, Repository } from "../shared/model";
import { Problem, type Tracker } from "./tracker";

const exec = promisify(execFile);
const GIT_TIMEOUT_MS = 7000;
const GIT_LOG_TIMEOUT_MS = 30_000;
const GIT_TREE_TIMEOUT_MS = 30_000;
const GIT_MAX_BUFFER = 4 * 1024 * 1024;
const GIT_TREE_MAX_BUFFER = 16 * 1024 * 1024;
const PROJECT_READ_LIMIT = 3;

type GitLimits = { timeout: number; maxBuffer: number };
type Settled<T> = { ok: true; value: T } | { ok: false; error: unknown };

function gitLimits(args: string[]): GitLimits {
  if (args[0] === "log") return { timeout: GIT_LOG_TIMEOUT_MS, maxBuffer: GIT_MAX_BUFFER };
  if (args[0] === "ls-tree") return { timeout: GIT_TREE_TIMEOUT_MS, maxBuffer: GIT_TREE_MAX_BUFFER };
  return { timeout: GIT_TIMEOUT_MS, maxBuffer: GIT_MAX_BUFFER };
}
function settle<T>(promise: Promise<T>): Promise<Settled<T>> {
  return promise.then(
    (value) => ({ ok: true, value }),
    (error: unknown) => ({ ok: false, error }),
  );
}
function gitFault(error: unknown) {
  if (!error || typeof error !== "object") return "";
  const fault = error as { code?: string; killed?: boolean };
  if (fault.killed || fault.code === "ETIMEDOUT") return "Git timed out";
  if (fault.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return "Git output exceeded the size limit";
  return "";
}
function readFailure(part: string, error: unknown) {
  const fault = gitFault(error);
  return fault ? `Could not read ${part}: ${fault}.` : `Could not read ${part}.`;
}
async function mapPool<T, R>(items: T[], limit: number, work: (item: T) => Promise<R>) {
  const out = new Array<R>(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const index = next++;
        out[index] = await work(items[index]);
      }
    }),
  );
  return out;
}

export async function git(path: string, ...args: string[]) {
  return (await gitOutput(path, args)).trimEnd();
}
async function gitOutput(path: string, args: string[], limits = gitLimits(args)) {
  const { stdout } = await exec(
    "git",
    [
      "--no-pager",
      "--no-optional-locks",
      "-c",
      "core.fsmonitor=false",
      "-c",
      "log.showSignature=false",
      "-C",
      path,
      ...args,
    ],
    {
      timeout: limits.timeout,
      maxBuffer: limits.maxBuffer,
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        GIT_TERMINAL_PROMPT: "0",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_NO_LAZY_FETCH: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        LC_ALL: "C",
      },
    },
  );
  return stdout;
}
export async function repoRoot(path: string) {
  if (!isAbsolute(path)) throw new Problem("Enter an absolute folder path on this Mac");
  try {
    const root = await realpath(path);
    if ((await git(root, "rev-parse", "--show-toplevel")) === root) return root;
  } catch {}
  throw new Problem("Choose the root folder of a readable local Git repository");
}
export function extractKeys(title: string, valid: Set<string>) {
  return [
    ...new Set(title.toUpperCase().match(/(?<![A-Z0-9])[A-Z][A-Z0-9]{1,9}-[1-9]\d*(?![A-Z0-9])/g) ?? []),
  ].filter((key) => valid.has(key));
}
async function readRepo(project: Project, tracker: Tracker): Promise<Repository> {
  const result: Repository = { project: project.key, branch: "", dirty: 0, refs: [] };
  try {
    const path = await repoRoot(project.path ?? "");
    const [current, branches, log, changes] = await Promise.all([
      settle(git(path, "branch", "--show-current")),
      settle(
        git(
          path,
          "for-each-ref",
          "--sort=-committerdate",
          "--count=100",
          "--format=%(refname:short)%00%(objectname)%00%(committerdate:iso-strict)",
          "refs/heads",
        ),
      ),
      settle(
        git(path, "log", "--all", `-${tracker.options().gitLimit}`, "--format=%H%x00%aI%x00%an%x00%s"),
      ),
      settle(
        git(
          path,
          "status",
          "--porcelain=v1",
          "--untracked-files=normal",
          "--ignore-submodules=all",
          "-z",
        ),
      ),
    ]);
    const failures: string[] = [];
    if (current.ok) result.branch = current.value || "Detached HEAD";
    else failures.push(readFailure("the current branch", current.error));
    if (changes.ok) result.dirty = changes.value.split("\0").filter((v) => v && v[2] === " ").length;
    else failures.push(readFailure("working tree status", changes.error));
    const rows = tracker.db.prepare("SELECT key,source FROM issues WHERE project=?").all(project.key);
    const valid = new Set(rows.map((i) => String(i.key)));
    const aliases = new Map(
      rows.filter((i) => i.source).map((i) => [String(i.source).split("/").at(-1), String(i.key)]),
    );
    const matched = (title: string) => [
      ...new Set([
        ...extractKeys(title, valid),
        ...[...title.matchAll(/(?:^|[\s(])#([1-9]\d*)\b/g)].flatMap((m) => aliases.get(m[1]) ?? []),
      ]),
    ];
    const links = tracker.links(project.key);
    const refs: GitRef[] = [];
    if (branches.ok) {
      for (const line of branches.value.split("\n").filter(Boolean)) {
        const [title, id, date] = line.split("\0");
        refs.push({
          project: project.key,
          type: "branch",
          title,
          id,
          date,
          author: "",
          keys: matched(title),
        });
      }
    } else failures.push(readFailure("branches", branches.error));
    if (log.ok) {
      for (const line of log.value.split("\n").filter(Boolean)) {
        const [id, date, author, title = ""] = line.split("\0");
        const keys = [
          ...new Set([...matched(title), ...links.filter((l) => l.sha === id).map((l) => l.key)]),
        ];
        refs.push({ project: project.key, type: "commit", id, title, author, date, keys });
      }
    } else failures.push(readFailure("recent commits", log.error));
    result.refs = refs;
    if (failures.length === 4)
      result.error =
        "Could not read this repository. Check Git, folder permissions and repository size.";
    else if (failures.length)
      result.error = `${failures.join(" ")} Showing the Git data that could be read.`;
  } catch (error) {
    result.error =
      error instanceof Problem
        ? error.message
        : "Could not read this repository. Check Git, folder permissions and repository size.";
  }
  return result;
}
export async function repositories(tracker: Tracker, key?: string) {
  const projects = (key ? [tracker.project(key)] : tracker.projects()).filter((project) => project.path);
  return mapPool(projects, PROJECT_READ_LIMIT, (project) => readRepo(project, tracker));
}

export async function repoLogos(path: string) {
  const root = await repoRoot(path);
  const files = (await git(root, "ls-tree", "-r", "--name-only", "-z", "HEAD")).split("\0");
  const candidates = files.filter(
    (name) =>
      /(?:^|\/)[^/]*(logo|favicon|icon|brand|wordmark|mark)[^/]*\.(svg|png|webp|ico|jpe?g)$/i.test(
        name,
      ) && !/(?:^|\/)(node_modules|vendor|dist|build)\//i.test(name),
  );
  const rank = (name: string) =>
    (/logo/i.test(name) ? 0 : /favicon/i.test(name) ? 50 : 100) + name.length;
  candidates.sort((a, b) => rank(a) - rank(b));
  const out: { file: string; image: string }[] = [];
  for (const file of candidates.slice(0, 14)) {
    const kind = file.split(".").pop()?.toLowerCase();
    const mime = kind === "svg" ? "svg+xml" : kind === "ico" ? "x-icon" : kind === "jpg" ? "jpeg" : kind;
    try {
      const { stdout } = await exec(
        "git",
        ["--no-pager", "--no-optional-locks", "-C", root, "cat-file", "blob", `HEAD:${file}`],
        {
          encoding: "buffer",
          maxBuffer: 512000,
          timeout: 3000,
          env: { PATH: process.env.PATH, GIT_TERMINAL_PROMPT: "0", GIT_NO_LAZY_FETCH: "1" },
        },
      );
      out.push({ file, image: `data:image/${mime};base64,${stdout.toString("base64")}` });
      if (out.length === 8) break;
    } catch {}
  }
  return out;
}

export async function linkedDiff(tracker: Tracker, request: Exclude<DiffRequest, { type: "review" }>) {
  const { key, id, type } = request;
  const issue = tracker.get(key);
  const [repo] = await repositories(tracker, issue.project);
  if (
    !repo?.refs.some(
      (ref) =>
        ref.type === type &&
        ref.id === id &&
        ref.keys.includes(key) &&
        (request.type === "commit" || ref.title === request.title),
    )
  )
    throw new Problem("This link changed. Refresh Git and reopen the diff.");
  const root = await repoRoot(tracker.project(issue.project).path ?? "");
  let base = "";
  if (type === "commit") {
    const parents = await git(root, "rev-list", "--parents", "-1", id);
    base = parents.split(" ")[1] ?? "";
  } else {
    for (const ref of [
      "refs/remotes/origin/main",
      "refs/heads/main",
      "refs/remotes/origin/HEAD",
      "refs/heads/master",
    ]) {
      base = await git(root, "merge-base", ref, id).catch(() => "");
      if (base) break;
    }
    if (!base)
      throw new Problem("No common base with main or the default branch. Open a linked commit instead.");
  }
  return readDiff(root, base, id);
}

export async function readDiff(root: string, base: string, target: string): Promise<ChangeSet> {
  // Pair raw NUL-delimited paths with patches so spaces and quoted names stay intact.
  const output = await gitOutput(root, [
    "diff-tree",
    "--root",
    "--no-commit-id",
    "-r",
    "--raw",
    "-z",
    "-p",
    "--no-renames",
    "--no-ext-diff",
    "--no-textconv",
    "--no-color",
    "--submodule=short",
    "--src-prefix=a/",
    "--dst-prefix=b/",
    ...(base ? [base] : []),
    target,
    "--",
  ]).catch(() => {
    throw new Problem("Cannot load this diff. Check the repository and the 4 MiB diff limit.");
  });
  if (!output) return { base, target, files: [] };
  const boundary = output.indexOf("\0\0");
  const paths = output
    .slice(0, boundary)
    .split("\0")
    .filter((_, index) => index % 2 === 1);
  const patches = output
    .slice(boundary + 2)
    .split(/^diff --git /m)
    .slice(1);
  if (boundary < 0 || patches.length !== paths.length)
    throw new Problem("Git returned an unsupported patch format.");
  return {
    base,
    target,
    files: paths.map((path, i) => ({ path, patch: patches[i].slice(patches[i].indexOf("\n") + 1) })),
  };
}
