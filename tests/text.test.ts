import assert from "node:assert/strict";
import { test } from "node:test";
import { planFor } from "../src/server/review-git";
import type { Issue } from "../src/shared/model";
import { truncate, truncateMarkdown } from "../src/shared/text";

test("truncation keeps whole characters within the limit", () => {
  assert.equal(truncate("short", 5), "short");
  assert.equal(truncate("abcdef", 5), "abcde");
  assert.equal(truncate("abc😀", 4), "abc");
  assert.equal(truncate("abc😀d", 5), "abc😀");
  assert.equal(truncate("a👩‍👩‍👧b", 6), "a");
  assert.equal(truncate("ae\u0301b", 2), "a");
  // One cluster longer than the limit still yields valid code points.
  assert.equal(truncate("👩‍👩‍👧", 4), "👩‍");
});

test("Markdown truncation cuts at a line and closes open code", () => {
  const note = "\n\n_Truncated._";
  assert.equal(truncateMarkdown("`a`", 200), "`a`");
  assert.equal(truncateMarkdown(`${"x".repeat(90)}\n${"y".repeat(200)}`, 200), "x".repeat(90) + note);
  const fenced = truncateMarkdown(`- \`\`\`js\n${"  let x;\n".repeat(100)}  \`\`\``, 400);
  assert.ok(fenced.endsWith(`  let x;\n  \`\`\`${note}`));
  assert.ok(fenced.length <= 400);
  const crlf = truncateMarkdown(`~~~\r\n${"code\r\n".repeat(100)}~~~`, 400);
  assert.ok(crlf.endsWith(`code\n~~~${note}`));
  // A closed fence needs nothing more.
  const closed = truncateMarkdown(`\`\`\`\ncode\n\`\`\`\n${"text\n".repeat(100)}`, 400);
  assert.equal(closed.match(/```/g)?.length, 2);
  assert.equal(truncateMarkdown(`\`${"z".repeat(400)}\``, 200), `\`${"z".repeat(99)}\`${note}`);
  // The cut lands inside the closing run.
  assert.equal(
    truncateMarkdown(`\`\`${"z".repeat(97)}\`\`${" more".repeat(50)}`, 200),
    `\`\`${"z".repeat(97)}\`\`${note}`,
  );
});

test("review body lists whole paths and counts the files left out", () => {
  const issue = {
    key: "KES-1",
    title: `${"t".repeat(241)}😀`,
    description: `Intro\n\`\`\`\n${"line of code\n".repeat(3000)}\`\`\``,
    source: null,
    labels: [],
    reviewer: "Reviewer",
    priority: "None",
  } as unknown as Issue;
  const files = Array.from({ length: 600 }, (_, i) => `src/folder/文件-${i}.ts`);
  const plan = (list: string[]) =>
    planFor({ files: list, stats: "stats", branch: "b" } as Parameters<typeof planFor>[0], issue, "");
  const { title, body } = plan(files);
  assert.equal(title, `KES-1 · ${"t".repeat(241)}`);
  assert.ok(body.includes("line of code\n```\n\n_Truncated._\n\n## Changes"));
  const section = body.split("## Changes\n\nstats\n\n")[1].split("\n\n## Review")[0];
  assert.ok(section.length <= 10000);
  const lines = section.split("\n");
  const last = lines.pop();
  assert.deepEqual(
    lines,
    files.slice(0, lines.length).map((f) => `- \`${f}\``),
  );
  assert.equal(last, `- and ${files.length - lines.length} more files`);
  assert.ok(!plan(files.slice(0, 5)).body.includes("more file"));
  assert.match(plan(["a", "b".repeat(10000)]).body, /- `a`\n- and 1 more file\n/);
});
