import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { promisify } from "node:util";
import type { GitRef, Project, Repository } from "../shared/model";
import { Problem, type Tracker } from "./tracker";

const exec = promisify(execFile);
export async function git(path: string, ...args: string[]) {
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
      timeout: 7000,
      maxBuffer: 4 * 1024 * 1024,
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
  return stdout.trimEnd();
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
      git(path, "branch", "--show-current"),
      git(
        path,
        "for-each-ref",
        "--sort=-committerdate",
        "--count=100",
        "--format=%(refname:short)%00%(objectname)%00%(committerdate:iso-strict)",
        "refs/heads",
      ),
      git(path, "log", "--all", `-${tracker.options().gitLimit}`, "--format=%H%x00%aI%x00%an%x00%s"),
      git(path, "status", "--porcelain=v1", "--untracked-files=normal", "--ignore-submodules=all", "-z"),
    ]);
    result.branch = current || "Detached HEAD";
    result.dirty = changes.split("\0").filter((v) => v && v[2] === " ").length;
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
    for (const line of branches.split("\n").filter(Boolean)) {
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
    for (const line of log.split("\n").filter(Boolean)) {
      const [id, date, author, title = ""] = line.split("\0");
      const keys = [
        ...new Set([...matched(title), ...links.filter((l) => l.sha === id).map((l) => l.key)]),
      ];
      refs.push({ project: project.key, type: "commit", id, title, author, date, keys });
    }
    result.refs = refs;
  } catch (error) {
    result.error =
      error instanceof Problem
        ? error.message
        : "Could not read this repository. Check Git, folder permissions and repository size.";
  }
  return result;
}
export async function repositories(tracker: Tracker, key?: string) {
  const projects = key ? [tracker.project(key)] : tracker.projects();
  const results: Repository[] = [];
  for (const p of projects) if (p.path) results.push(await readRepo(p, tracker));
  return results;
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
