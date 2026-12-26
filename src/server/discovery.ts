import { readdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, relative, resolve } from "node:path";
import type { Discovery } from "../shared/model";
import { git } from "./git";
import { Problem, type Tracker } from "./tracker";

export const codeFolder = resolve(process.env.KESTREL_CODE_ROOT || join(homedir(), "Desktop", "Code"));
const ignored = new Set([
  "node_modules",
  "library",
  "system",
  "applications",
  "private",
  "volumes",
  "trash",
  "dist",
  "build",
  "coverage",
  "vendor",
  "target",
  "__pycache__",
  "venv",
  "deriveddata",
  "out",
  "pods",
  "bower_components",
  "cache",
]);
type Tree = { common: string; path: string };
type Scan = { root: string; trees: Tree[]; checked: string; skipped: number; limited: boolean };

// Look only at folder entries and Git administrative paths. Stop at the first
// repository on each path so a checkout's files never enter the scan queue.
export async function scanCode(root = codeFolder): Promise<Scan> {
  const result: Scan = { root, trees: [], checked: "", skipped: 0, limited: false };
  const queue = [{ dir: root, depth: 0 }];
  const maxDirs = 4000;
  for (let idx = 0; idx < queue.length; idx++) {
    const { dir, depth } = queue[idx];
    try {
      const entries = await readdir(dir, { withFileTypes: true });
      const marker = entries.find((e) => e.name === ".git");
      if (marker) {
        if (marker.isDirectory() || marker.isFile()) {
          const path = await realpath(dir);
          const [top, common] = (
            await git(path, "rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir")
          ).split("\n");
          if (top === path && common) result.trees.push({ path, common });
          else result.skipped++;
        }
        continue;
      }
      for (const e of entries) {
        if (
          e.name.startsWith(".") ||
          !e.isDirectory() ||
          ignored.has(e.name.toLowerCase()) ||
          /\.(app|bundle|framework|xcodeproj|xcworkspace)$/i.test(e.name)
        )
          continue;
        if (depth >= 8 || queue.length >= maxDirs) {
          result.limited = true;
          break;
        }
        queue.push({ dir: join(dir, e.name), depth: depth + 1 });
      }
    } catch {
      if (dir === root)
        throw new Problem("Cannot read the Code folder. Check its location and Mac folder permissions.");
      result.skipped++;
    }
  }
  result.checked = new Date().toISOString();
  return result;
}

function uniqueName(name: string, taken: Set<string>, max: number, separator: string) {
  let value = name.slice(0, max);
  for (let n = 2; taken.has(value.toUpperCase()); n++) {
    const suffix = separator + n;
    value = name.slice(0, max - suffix.length) + suffix;
  }
  taken.add(value.toUpperCase());
  return value;
}
function prefix(name: string) {
  const words =
    name
      .replace(/([a-z])([A-Z])/g, "$1 $2")
      .toUpperCase()
      .match(/[A-Z0-9]+/g) ?? [];
  const initials = words.length >= 3 ? words.map((w) => w[0]).join("") : words.join("");
  const base = initials.replace(/^[0-9]+/, "").slice(0, 4);
  return base.length >= 2 ? base : `${base || "P"}X`;
}
export function discover(scan: Scan, tracker: Tracker): Discovery {
  const { trees, ...info } = scan;
  const assigned = tracker.db.prepare("SELECT key,path FROM projects").all();
  const connected = new Set(assigned.map((r) => r.path));
  for (const row of tracker.db.prepare("SELECT path FROM excluded").all()) connected.add(row.path);
  const prefixes = new Set(assigned.map((r) => String(r.key)));
  const names = new Set(
    [...tracker.projects(), ...tracker.projects(true)].map((p) => p.name.toUpperCase()),
  );
  const groups = new Map<string, string[]>();
  for (const { path, common } of trees) {
    const paths = groups.get(common) ?? [];
    if (common === join(path, ".git")) paths.unshift(path);
    else paths.push(path);
    groups.set(common, paths);
  }
  const repositories = [...groups.values()]
    .filter((paths) => !paths.some((p) => connected.has(p)))
    .sort((a, b) => basename(a[0]).localeCompare(basename(b[0])))
    .map((paths) => {
      const path = paths[0];
      const name = uniqueName(basename(path).trim() || "Project", names, 60, " ");
      return {
        name,
        relative: relative(scan.root, path) || ".",
        path,
        paths,
        prefix: uniqueName(prefix(name), prefixes, 10, ""),
      };
    });
  return { ...info, repositories };
}

let pending: Promise<Scan> | undefined;
let cacheKey = "";
let cached: Scan | undefined;
async function scanAll(roots: string[]) {
  const scans = await Promise.allSettled(
    roots.map((root) => scanCode(resolve(root.replace(/^~\//, `${homedir()}/`)))),
  );
  const ok = scans.flatMap((s) => (s.status === "fulfilled" ? [s.value] : []));
  if (!ok.length)
    throw new Problem(
      "Cannot read the configured folders. Check the paths in Settings → Git & sync and folder access in System Settings → Privacy & Security → Files & Folders.",
    );
  return {
    root: roots.join(", "),
    trees: [...new Map(ok.flatMap((s) => s.trees).map((t) => [t.path, t])).values()],
    checked: new Date().toISOString(),
    limited: ok.some((s) => s.limited),
    skipped: ok.reduce((n, s) => n + s.skipped, scans.length - ok.length),
  };
}
export async function discovery(tracker: Tracker, force = false) {
  const roots = tracker.options().roots;
  const key = JSON.stringify(roots);
  if (cacheKey !== key) {
    cached = undefined;
    pending = undefined;
    cacheKey = key;
  }
  if (!force && cached && Date.now() - Date.parse(cached.checked) < 30000)
    return discover(cached, tracker);
  pending ??= scanAll(roots);
  const task = pending;
  try {
    const value = await task;
    if (cacheKey === key) cached = value;
    return discover(value, tracker);
  } finally {
    if (task === pending) pending = undefined;
  }
}
