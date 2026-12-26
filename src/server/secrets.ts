import { spawn } from "node:child_process";
import { once } from "node:events";
import { Problem } from "./tracker";

// Matched text must never leave this module: findings carry only a kind, path and line.
const known: [kind: string, pattern: RegExp][] = [
  ["GitHub token", /(?<![A-Za-z0-9])(?:gh[pousr]_\w{36,}|github_pat_\w{50,})/g],
  ["GitLab token", /(?<![A-Za-z0-9])glpat-[\w-]{20,}/g],
  ["AWS access key", /(?<![A-Za-z0-9])(?:AKIA|ASIA)[A-Z2-7]{16}(?![A-Za-z0-9])/g],
  [
    "AWS secret key",
    /aws_?secret_?(?:access_?)?key["']?\s{0,8}[:=]\s{0,8}["']?[A-Za-z0-9/+]{40}(?![A-Za-z0-9/+])/gi,
  ],
  ["Google credential", /(?<![A-Za-z0-9])(?:AIza[\w-]{35}|GOCSPX-[\w-]{28}|ya29\.[\w-]{20,})/g],
  ["Azure storage key", /AccountKey=[A-Za-z0-9+/]{86}==/g],
  ["DigitalOcean token", /(?<![A-Za-z0-9])do[opr]_v1_[a-f0-9]{64}/g],
  ["Slack token", /(?<![A-Za-z0-9])(?:xox[abeoprs]|xapp)-[\w-]{16,}/g],
  ["Slack webhook", /hooks\.slack\.com\/services\/T\w{6,}\/B\w{6,}\/\w{16,}/g],
  ["Stripe key", /(?<![A-Za-z0-9])[rs]k_live_[A-Za-z0-9]{16,}/g],
  ["AI provider key", /(?<![A-Za-z0-9-])sk-(?:(?:ant|proj|svcacct)-[\w-]{20,}|[A-Za-z0-9]{32,})/g],
  ["npm token", /(?<![A-Za-z0-9])npm_[A-Za-z0-9]{36}/g],
];
const privateKey = /-----BEGIN (?:[A-Z0-9]+ ){0,3}PRIVATE KEY(?: BLOCK)?-----/;
// A credential-like name assigned one opaque literal. Only quoted values may contain dots,
// which keeps property access such as `token = config.token` out.
const assignment =
  /(?:secret|token|passw(?:or)?d|authorization|credential|(?:api|access|private|account)[_-]?key)[\w.-]{0,40}["'`]?\]?\s{0,8}(?::\s{0,8}string\s{0,8})?(?::=|=>|=|:)\s{0,8}(?:(["'`])(?:(?:Bearer|Basic) )?([\w+/~.-]{20,}={0,2})\1|(?:(?:Bearer|Basic) )?([\w+/~-]{20,}={0,2})(?![\w+/~.([=-]))/gi;
const placeholder = /example|placeholder|change_?me|your[_-]|x{8}/i;

function entropy(text: string) {
  const counts = new Map<string, number>();
  for (const c of text) counts.set(c, (counts.get(c) ?? 0) + 1);
  let bits = 0;
  for (const n of counts.values()) bits -= (n / text.length) * Math.log2(n / text.length);
  return bits;
}
// Names, paths and UUIDs have separators or few digits. Random keys have a long mixed run.
const opaque = (value: string) =>
  entropy(value) >= 3 &&
  (value.match(/[A-Za-z0-9]{20,}/g) ?? []).some(
    (run) => /\d.*\d/.test(run) && /[a-z].*[a-z]/i.test(run),
  );

export function secretIn(line: string) {
  if (privateKey.test(line)) return "private key";
  for (const [kind, pattern] of known)
    for (const [value] of line.matchAll(pattern))
      if (!placeholder.test(value) && entropy(value) >= 2.5) return kind;
  for (const match of line.matchAll(assignment)) {
    const value = match[2] ?? match[3];
    if (!placeholder.test(value) && opaque(value)) return "hard-coded credential";
  }
}

export async function checkSecrets(root: string, base: string, tree: string) {
  // Stream so large generated files do not hit a buffer limit. --text includes files that
  // .gitattributes hides from diffs.
  const child = spawn(
    "git",
    [
      "--no-pager",
      "-c",
      "core.quotePath=false",
      "diff-tree",
      "-r",
      "-p",
      "-U0",
      "--inter-hunk-context=0",
      "--text",
      "--no-renames",
      "--no-ext-diff",
      "--no-textconv",
      "--no-color",
      "--submodule=short",
      "--src-prefix=a/",
      "--dst-prefix=b/",
      base,
      tree,
      "--",
    ],
    { cwd: root, stdio: ["ignore", "pipe", "ignore"], timeout: 45000 },
  );
  const closed = once(child, "close").then(
    ([code]) => code === 0,
    () => false,
  );
  const found: string[] = [];
  let path = "";
  let line = 0;
  // Hunk sizes distinguish file headers from added text that looks like one.
  let removed = 0;
  let added = 0;
  const read = (text: string) => {
    if (removed || added) {
      if (text[0] === "-") removed--;
      else if (text[0] === "+") {
        const kind = secretIn(text.slice(1));
        if (kind) found.push(`${kind} at ${path}:${line}`);
        line++;
        added--;
      }
      return;
    }
    const hunk = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(text);
    if (hunk) {
      removed = Number(hunk[1] ?? 1);
      line = Number(hunk[2]);
      added = Number(hunk[3] ?? 1);
    } else if (text.startsWith("+++ "))
      path = text
        .slice(4)
        .replace(/\t$/, "")
        .replace(/^("?)b\//, "$1");
  };
  let rest = "";
  child.stdout.setEncoding("utf8");
  for await (const chunk of child.stdout) {
    const lines = String(chunk).split("\n");
    lines[0] = rest + lines[0];
    rest = lines.pop() ?? "";
    for (const text of lines) read(text);
  }
  if (!(await closed) || rest || removed || added)
    throw new Problem("Could not check the changes for secrets. Check the repository and retry.");
  if (found.length)
    throw new Problem(
      `The changes include potential secrets: ${found.slice(0, 5).join(", ")}${
        found.length > 5 ? ` and ${found.length - 5} more` : ""
      }. Remove them before publishing, and rotate any real credential.`,
    );
}
