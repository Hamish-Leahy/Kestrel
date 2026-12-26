import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import type { Dirent } from "node:fs";
import { lstat, readdir, readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, resolve, sep } from "node:path";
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
const MAX_CACHE_ENTRIES = 64;
const MAX_REF_ENTRIES = 5000;
const MAX_REF_DEPTH = 16;
const MAX_HEAD_CONTENT_READS = 200;
const SAFE_REF = /^refs\/[A-Za-z0-9._/@+-]+$/;

export type RepositoryReadOptions = {
  refresh?: boolean;
  status?: boolean;
};

type GitLimits = { timeout: number; maxBuffer: number };
type Settled<T> = { ok: true; value: T } | { ok: false; error: unknown };
type RawBranch = { title: string; id: string; date: string };
type RawCommit = { id: string; date: string; author: string; title: string };
type CachedLocation = {
  root: string;
  gitDir: string;
  commonDir: string;
  marker: string;
};
type CachedHistory = {
  stamp: string;
  branch: string;
  branches: RawBranch[];
  commits: RawCommit[];
};
type CachedStatus = {
  stamp: string;
  dirty: number;
};
type RepoCacheEntry = {
  location: CachedLocation;
  history?: CachedHistory;
  status?: CachedStatus;
};
type HistoryRead = {
  branch: string;
  branches: RawBranch[];
  commits: RawCommit[];
  branchError?: string;
  refsError?: string;
  logError?: string;
  complete: boolean;
};
type StatusRead = {
  dirty: number;
  error?: string;
  complete: boolean;
};

const repoCache = new Map<string, RepoCacheEntry>();
const inFlightHistory = new Map<string, Promise<HistoryRead>>();
const inFlightStatus = new Map<string, Promise<StatusRead>>();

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
function isMissing(error: unknown) {
  if (!error || typeof error !== "object") return false;
  const code = (error as { code?: string }).code;
  return code === "ENOENT" || code === "ENOTDIR";
}
function hashParts(parts: string[]) {
  const hash = createHash("sha256");
  for (const part of parts) hash.update(part).update("\0");
  return hash.digest("hex");
}
async function statSig(path: string, expect?: "dir" | "file", follow = true) {
  try {
    const info = await (follow ? stat(path, { bigint: true }) : lstat(path, { bigint: true }));
    if (expect === "dir" && !info.isDirectory()) return "other";
    if (expect === "file" && !info.isFile()) return "other";
    const type = info.isDirectory() ? "d" : info.isFile() ? "f" : info.isSymbolicLink() ? "l" : "o";
    return `${type}:${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
  } catch (error) {
    return isMissing(error) ? "missing" : null;
  }
}
async function readSmallFile(
  path: string,
  maxBytes = 4096,
): Promise<{ sig: string; text: string } | "missing" | null> {
  try {
    const info = await stat(path, { bigint: true });
    if (!info.isFile() || info.size > BigInt(maxBytes)) return null;
    const text = (await readFile(path, "utf8")).trim();
    return { sig: `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${text}`, text };
  } catch (error) {
    return isMissing(error) ? "missing" : null;
  }
}
async function gitMarker(root: string) {
  try {
    const dotGit = join(root, ".git");
    const info = await lstat(dotGit, { bigint: true });
    if (info.isDirectory()) return `d:${info.dev}:${info.ino}`;
    if (info.isFile()) {
      if (info.size > 4096n) return null;
      return `f:${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}:${(await readFile(dotGit, "utf8")).trim()}`;
    }
    return null;
  } catch {
    return null;
  }
}
async function headStamp(gitDir: string, commonDir: string) {
  const head = await readSmallFile(join(gitDir, "HEAD"));
  if (!head || head === "missing") return null;
  if (!head.text.startsWith("ref:")) return `detached:${head.sig}`;
  const refName = head.text.slice(4).trim();
  if (!SAFE_REF.test(refName) || refName.split("/").includes("..")) return null;
  const commonTarget = resolve(commonDir, refName);
  if (!commonTarget.startsWith(commonDir + sep)) return null;
  const common = await readSmallFile(commonTarget, 256);
  if (common === null) return null;
  const commonSig = common === "missing" ? "missing" : common.sig;
  if (gitDir === commonDir) return `sym:${head.sig}|${commonSig}`;
  const localTarget = resolve(gitDir, refName);
  if (!localTarget.startsWith(gitDir + sep)) return null;
  const local = await readSmallFile(localTarget, 256);
  if (local === null) return null;
  return `sym:${head.sig}|${commonSig}|${local === "missing" ? "missing" : local.sig}`;
}
async function walkRefs(refsDir: string): Promise<string | null> {
  const rootSig = await statSig(refsDir, "dir", false);
  if (rootSig === null) return null;
  if (rootSig === "missing") return "missing";
  const entries = [`D::${rootSig}`];
  let count = 0;
  let headReads = 0;
  async function visit(dir: string, prefix: string, depth: number, inHeads: boolean): Promise<boolean> {
    if (depth > MAX_REF_DEPTH) return false;
    let items: Dirent[];
    try {
      items = await readdir(dir, { withFileTypes: true });
    } catch (error) {
      return isMissing(error);
    }
    items.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const item of items) {
      if (++count > MAX_REF_ENTRIES) return false;
      const full = join(dir, item.name);
      const rel = prefix ? `${prefix}/${item.name}` : item.name;
      if (item.isDirectory()) {
        const dirSig = await statSig(full, "dir", false);
        if (!dirSig) return false;
        entries.push(`D:${rel}:${dirSig}`);
        if (!(await visit(full, rel, depth + 1, inHeads || rel === "heads"))) return false;
      } else if (inHeads && item.isFile() && headReads < MAX_HEAD_CONTENT_READS) {
        headReads++;
        const ref = await readSmallFile(full, 128);
        if (ref === null) return false;
        entries.push(`H:${rel}:${ref === "missing" ? "missing" : ref.sig}`);
      } else {
        const fileSig = await statSig(full, undefined, false);
        if (!fileSig) return false;
        entries.push(`F:${rel}:${fileSig}`);
      }
    }
    return true;
  }
  return (await visit(refsDir, "", 0, false)) ? hashParts(entries) : null;
}
async function repoStamps(location: CachedLocation, gitLimit: number, includeStatus: boolean) {
  if (!location.marker) return { history: null, status: null };
  const { root, gitDir, commonDir, marker } = location;
  const [
    head,
    packedRefs,
    commonReftable,
    localReftable,
    headLog,
    commonRefs,
    localRefs,
    index,
    rootDir,
    gitignore,
    exclude,
  ] = await Promise.all([
    headStamp(gitDir, commonDir),
    statSig(join(commonDir, "packed-refs"), "file"),
    readSmallFile(join(commonDir, "reftable", "tables.list"), 65536),
    gitDir !== commonDir ? readSmallFile(join(gitDir, "reftable", "tables.list"), 65536) : "same",
    statSig(join(gitDir, "logs", "HEAD"), "file"),
    walkRefs(join(commonDir, "refs")),
    gitDir !== commonDir ? walkRefs(join(gitDir, "refs")) : "same",
    includeStatus ? statSig(join(gitDir, "index"), "file") : "skip",
    includeStatus ? statSig(root, "dir") : "skip",
    includeStatus ? statSig(join(root, ".gitignore"), "file") : "skip",
    includeStatus ? statSig(join(commonDir, "info", "exclude"), "file") : "skip",
  ]);
  const reftableSig =
    commonReftable === null
      ? null
      : typeof commonReftable === "string"
        ? commonReftable
        : commonReftable.sig;
  const localReftableSig =
    localReftable === null
      ? null
      : typeof localReftable === "string"
        ? localReftable
        : localReftable.sig;
  const history =
    head && packedRefs && reftableSig && localReftableSig && headLog && commonRefs && localRefs
      ? hashParts([
          String(gitLimit),
          marker,
          head,
          packedRefs,
          reftableSig,
          localReftableSig,
          headLog,
          commonRefs,
          localRefs,
        ])
      : null;
  const status =
    includeStatus &&
    head &&
    packedRefs &&
    reftableSig &&
    localReftableSig &&
    index &&
    rootDir &&
    gitignore &&
    exclude
      ? hashParts([
          marker,
          head,
          packedRefs,
          reftableSig,
          localReftableSig,
          index,
          rootDir,
          gitignore,
          exclude,
        ])
      : null;
  return { history, status };
}
async function resolveLocation(rawPath: string, refresh: boolean): Promise<CachedLocation> {
  if (!isAbsolute(rawPath)) throw new Problem("Enter an absolute folder path on this Mac");
  let root: string;
  try {
    root = await realpath(rawPath);
  } catch {
    throw new Problem("Choose the root folder of a readable local Git repository");
  }
  const existing = repoCache.get(root);
  if (!refresh && existing) {
    const marker = await gitMarker(root);
    if (marker && marker === existing.location.marker) {
      repoCache.delete(root);
      repoCache.set(root, existing);
      return existing.location;
    }
    repoCache.delete(root);
  }
  try {
    const [top, rawGitDir, rawCommonDir] = (
      await git(
        root,
        "rev-parse",
        "--path-format=absolute",
        "--show-toplevel",
        "--git-dir",
        "--git-common-dir",
      )
    ).split("\n");
    if (top !== root || !rawGitDir || !rawCommonDir) throw new Error("Not repository root");
    const [gitDir, commonDir, marker] = await Promise.all([
      realpath(rawGitDir),
      realpath(rawCommonDir),
      gitMarker(root),
    ]);
    return { root, gitDir, commonDir, marker: marker ?? "" };
  } catch {
    repoCache.delete(root);
    throw new Problem("Choose the root folder of a readable local Git repository");
  }
}
function storeCache(
  location: CachedLocation,
  update: { history?: CachedHistory; status?: CachedStatus },
  replace = false,
) {
  if (replace) repoCache.delete(location.root);
  if (!location.marker || (!update.history && !update.status)) return;
  const existing = repoCache.get(location.root);
  const next: RepoCacheEntry =
    existing && existing.location.marker === location.marker ? { ...existing, location } : { location };
  if (update.history) next.history = update.history;
  if (update.status) next.status = update.status;
  repoCache.delete(location.root);
  repoCache.set(location.root, next);
  while (repoCache.size > MAX_CACHE_ENTRIES) {
    const oldest = repoCache.keys().next().value;
    if (oldest === undefined) break;
    repoCache.delete(oldest);
  }
}
async function fetchHistory(path: string, gitLimit: number): Promise<HistoryRead> {
  const [current, branchLines, logLines] = await Promise.all([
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
    settle(git(path, "log", "--all", `-${gitLimit}`, "--format=%H%x00%aI%x00%an%x00%s")),
  ]);
  const branch = current.ok ? current.value || "Detached HEAD" : "";
  const branchError = current.ok ? undefined : readFailure("the current branch", current.error);
  const branches: RawBranch[] = [];
  let refsError: string | undefined;
  if (branchLines.ok) {
    for (const line of branchLines.value.split("\n").filter(Boolean)) {
      const [title, id, date] = line.split("\0");
      branches.push({ title, id, date });
    }
  } else refsError = readFailure("branches", branchLines.error);
  const commits: RawCommit[] = [];
  let logError: string | undefined;
  if (logLines.ok) {
    for (const line of logLines.value.split("\n").filter(Boolean)) {
      const [id, date, author, title = ""] = line.split("\0");
      commits.push({ id, date, author, title });
    }
  } else logError = readFailure("recent commits", logLines.error);
  return {
    branch,
    branches,
    commits,
    branchError,
    refsError,
    logError,
    complete: !branchError && !refsError && !logError,
  };
}
async function fetchStatus(path: string): Promise<StatusRead> {
  const changes = await settle(
    git(path, "status", "--porcelain=v1", "--untracked-files=normal", "--ignore-submodules=all", "-z"),
  );
  if (changes.ok) {
    return {
      dirty: changes.value.split("\0").filter((v) => v && v[2] === " ").length,
      complete: true,
    };
  }
  return { dirty: 0, error: readFailure("working tree status", changes.error), complete: false };
}
function coalesce<T>(map: Map<string, Promise<T>>, key: string | null, run: () => Promise<T>) {
  if (!key) return run();
  const pending = map.get(key);
  if (pending) return pending;
  const task = run().finally(() => {
    if (map.get(key) === task) map.delete(key);
  });
  map.set(key, task);
  return task;
}
function projectRefs(
  projectKey: string,
  tracker: Tracker,
  branches: RawBranch[],
  commits: RawCommit[],
): GitRef[] {
  const rows = tracker.db.prepare("SELECT key,source FROM issues WHERE project=?").all(projectKey);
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
  const links = tracker.links(projectKey);
  const refs: GitRef[] = [];
  for (const { title, id, date } of branches) {
    refs.push({
      project: projectKey,
      type: "branch",
      title,
      id,
      date,
      author: "",
      keys: matched(title),
    });
  }
  for (const { id, date, author, title } of commits) {
    const keys = [
      ...new Set([...matched(title), ...links.filter((l) => l.sha === id).map((l) => l.key)]),
    ];
    refs.push({ project: projectKey, type: "commit", id, title, author, date, keys });
  }
  return refs;
}
export function clearGitCache() {
  repoCache.clear();
  inFlightHistory.clear();
  inFlightStatus.clear();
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
async function readRepo(
  project: Project,
  tracker: Tracker,
  options: RepositoryReadOptions = {},
): Promise<Repository> {
  const result: Repository = { project: project.key, branch: "", dirty: 0, refs: [] };
  try {
    const refresh = options.refresh === true;
    const includeStatus = options.status !== false;
    const location = await resolveLocation(project.path ?? "", refresh);
    const gitLimit = tracker.options().gitLimit;
    const stamps = await repoStamps(location, gitLimit, includeStatus);
    const existing = repoCache.get(location.root);
    const validEntry =
      !refresh && existing && existing.location.marker === location.marker ? existing : undefined;
    const cachedHistory =
      validEntry?.history && stamps.history && validEntry.history.stamp === stamps.history
        ? validEntry.history
        : undefined;
    const cachedStatus =
      includeStatus && validEntry?.status && stamps.status && validEntry.status.stamp === stamps.status
        ? validEntry.status
        : undefined;
    const [freshHistory, freshStatus] = await Promise.all([
      cachedHistory
        ? Promise.resolve(undefined)
        : coalesce(
            inFlightHistory,
            !refresh && stamps.history ? `${location.root}\0${stamps.history}` : null,
            () => fetchHistory(location.root, gitLimit),
          ),
      !includeStatus || cachedStatus
        ? Promise.resolve(undefined)
        : coalesce(
            inFlightStatus,
            !refresh && stamps.status ? `${location.root}\0${stamps.status}` : null,
            () => fetchStatus(location.root),
          ),
    ]);
    storeCache(
      location,
      {
        history:
          freshHistory?.complete && stamps.history
            ? {
                stamp: stamps.history,
                branch: freshHistory.branch,
                branches: freshHistory.branches,
                commits: freshHistory.commits,
              }
            : undefined,
        status:
          freshStatus?.complete && stamps.status
            ? { stamp: stamps.status, dirty: freshStatus.dirty }
            : undefined,
      },
      refresh,
    );
    const history = cachedHistory ?? freshHistory;
    if (!history) throw new Error("Missing Git history");
    result.branch = history.branch;
    result.dirty = includeStatus ? (cachedStatus?.dirty ?? freshStatus?.dirty ?? 0) : 0;
    result.refs = projectRefs(project.key, tracker, history.branches, history.commits);
    const failures = [
      freshHistory?.branchError,
      freshStatus?.error,
      freshHistory?.refsError,
      freshHistory?.logError,
    ].filter((value): value is string => !!value);
    const attempted = (cachedHistory ? 0 : 3) + (includeStatus && !cachedStatus ? 1 : 0);
    const hasData = !!cachedHistory || !!cachedStatus || failures.length < attempted;
    if (failures.length && !hasData)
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
export async function repositories(tracker: Tracker, key?: string, options?: RepositoryReadOptions) {
  const projects = (key ? [tracker.project(key)] : tracker.projects()).filter((project) => project.path);
  return mapPool(projects, PROJECT_READ_LIMIT, (project) => readRepo(project, tracker, options));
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
  const [repo] = await repositories(tracker, issue.project, { status: false });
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
