import { extname } from "node:path";
import { git, repoRoot } from "./git";
import { Problem, type Tracker } from "./tracker";

const languages: Record<string, string> = {
  ts: "TypeScript",
  tsx: "TypeScript",
  js: "JavaScript",
  jsx: "JavaScript",
  mjs: "JavaScript",
  cjs: "JavaScript",
  py: "Python",
  rs: "Rust",
  go: "Go",
  rb: "Ruby",
  java: "Java",
  kt: "Kotlin",
  swift: "Swift",
  cs: "C#",
  cpp: "C++",
  c: "C",
  php: "PHP",
  html: "HTML",
  css: "CSS",
  scss: "SCSS",
  vue: "Vue",
  svelte: "Svelte",
  dart: "Dart",
  sql: "SQL",
};
const skip =
  /(^|\/)(?:\.[^/]+|node_modules|vendor|dist|coverage|build|target|out|__pycache__|generated|secrets?)(\/|$)|(?:\.min\.\w+|\.pem|\.key|\.env)$/i;
const testPath = /(^|\/)(__tests__|tests?|specs?)\/|[._-](test|spec)\.|(^|\/)test_/i;
const entryPath =
  /(^|\/)(main|index|server|app|cli|mod|lib|__main__|manage|program|routes?|page)\.\w+$/i;
const inline = (text: string) => `\`${text.replace(/[`\p{C}]/gu, " ").slice(0, 140)}\``;
function counts(values: string[]) {
  const tally = new Map<string, number>();
  for (const v of values) tally.set(v, (tally.get(v) ?? 0) + 1);
  return [...tally].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}
function names(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return [];
  return Object.keys(value)
    .filter((k) => /^[a-zA-Z0-9@][a-zA-Z0-9@_.:/-]{0,79}$/.test(k))
    .sort();
}

// Inspect regular blobs from one local commit. Never walk the working tree, follow a symlink
// or run a repository command. Only file names, identifiers and package names enter the draft.
export async function documentDraft(tracker: Tracker, key: string) {
  const project = tracker.project(key);
  if (!project.path) throw new Problem("Connect a Git repository to this project first.");
  const root = await repoRoot(project.path);
  const commit = await git(root, "rev-parse", "--verify", "HEAD^{commit}").catch(() => {
    throw new Problem("This repository needs a local commit first.");
  });
  const tree = await git(root, "ls-tree", "-rlz", commit).catch((error: unknown) => {
    const fault =
      error && typeof error === "object" ? (error as { code?: string; killed?: boolean }) : undefined;
    if (fault?.killed || fault?.code === "ETIMEDOUT")
      throw new Problem(
        "Git timed out while reading the local file list. Verify the checkout and its size.",
      );
    if (fault?.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER")
      throw new Problem("The local file list is too large to read.");
    throw new Problem("Couldn’t read the local file list. Verify the checkout and its size.");
  });
  const files = tree.split("\0").flatMap((line) => {
    const m = /^100(?:644|755) blob ([0-9a-f]+) +([0-9]+)\t([^\r\n\t]+)$/.exec(line);
    if (!m || skip.test(m[3])) return [];
    const path = m[3];
    return [
      {
        path,
        hash: m[1],
        size: Number(m[2]),
        language: languages[extname(path).slice(1).toLowerCase()],
      },
    ];
  });
  if (!files.length) throw new Problem("No supported files found in this commit.");
  const read = async (file: (typeof files)[number]) =>
    file.size > 200000 ? "" : git(root, "cat-file", "blob", file.hash).catch(() => "");
  const source = files.filter((f) => f.language);
  const tests = files.filter((f) => testPath.test(f.path));
  const lines = [
    `Local snapshot of ${inline(key)} at commit ${inline(commit.slice(0, 12))}. Scanned ${files.length} tracked files, including ${source.length} source files.`,
  ];
  function section(title: string, rows: string[]) {
    if (rows.length) lines.push(`## ${title}`, rows.map((r) => `- ${r}`).join("\n"));
  }
  section(
    "Languages",
    counts(source.map((f) => f.language))
      .slice(0, 12)
      .map(([name, n]) => `${name} · ${n} ${n === 1 ? "file" : "files"}`),
  );
  const areas = files.map(({ path }) =>
    path
      .split("/")
      .slice(0, path.includes("/") && /^(src|apps|packages|lib)\/[^/]+\//.test(path) ? 2 : 1)
      .join("/"),
  );
  const directories = counts(areas.filter((_, i) => files[i].path.includes("/"))).slice(0, 20);
  section(
    "Repository map",
    directories.map(([area, n]) => {
      const examples = source
        .filter((f) => f.path.startsWith(`${area}/`))
        .slice(0, 2)
        .map((f) => inline(f.path.slice(area.length + 1)));
      return `${inline(`${area}/`)} — ${n} ${n === 1 ? "file" : "files"}${examples.length ? ` including ${examples.join(", ")}` : ""}`;
    }),
  );
  const manifest = files.find((f) => f.path === "package.json");
  if (manifest) {
    const text = await read(manifest);
    let pkg: Record<string, unknown> = {};
    try {
      pkg = JSON.parse(text) ?? {};
    } catch {
      lines.push("Package metadata could not be read.");
    }
    const manager = files.some((f) => f.path === "pnpm-lock.yaml")
      ? "pnpm"
      : files.some((f) => f.path === "yarn.lock")
        ? "yarn"
        : files.some((f) => /^bun.lockb?$/.test(f.path))
          ? "bun"
          : "npm";
    section(
      "Project scripts",
      names(pkg.scripts)
        .slice(0, 18)
        .map((s) => inline(`${manager} run ${s}`)),
    );
    const dependencies = names(pkg.dependencies);
    if (dependencies.length)
      lines.push(
        "## Runtime dependencies",
        dependencies.slice(0, 30).map(inline).join(", ") + (dependencies.length > 30 ? " …" : ""),
      );
  }
  const modules = source
    .filter((f) => !testPath.test(f.path) && !/\.(css|html|scss|sql)$/.test(f.path))
    .sort(
      (a, b) =>
        Number(entryPath.test(b.path)) - Number(entryPath.test(a.path)) || a.path.length - b.path.length,
    )
    .slice(0, 18);
  const symbols =
    /^(?:export\s+(?:default\s+)?(?:async\s+)?(?:function|class|const|interface|type|enum)|(?:async\s+)?def|class|(?:pub\s+)?(?:async\s+)?(?:fn|struct|enum)|(?:public\s+)?(?:final\s+)?(?:class|interface|func)|func(?:\s+\([^)]+\))?)\s+([A-Za-z][A-Za-z0-9_]{0,59})\b/gm;
  const rows: string[] = [];
  for (const file of modules) {
    const body = await read(file);
    const ids = [...new Set(Array.from(body.matchAll(symbols), (m) => m[1]))].slice(0, 6);
    rows.push(inline(file.path) + (ids.length ? ` — ${ids.map(inline).join(", ")}` : ""));
  }
  section("Key files and declarations", rows);
  section(
    "Test files",
    tests.slice(0, 12).map((f) => inline(f.path)),
  );
  section(
    "Further reading",
    files
      .filter((f) => /\.(md|mdx|rst)$/i.test(f.path))
      .slice(0, 12)
      .map((f) => inline(f.path)),
  );
  if (tracker.project(key).path !== project.path)
    throw new Problem("The connected repository changed. Generate again.", 409);
  return {
    title: `${project.name} codebase guide`,
    description: lines.join("\n\n"),
    project: key,
    commit,
  };
}
