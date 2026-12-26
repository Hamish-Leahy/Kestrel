import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import { openDatabase } from "../src/server/storage";
import { Tracker } from "../src/server/tracker";
import { readUsage } from "../src/server/usage";
import { createIssue } from "../src/shared/model";
import { breakdown, summarize } from "../src/shared/usage";

const now = new Date("2026-04-14T10:00:00.000Z");
const sample = {
  inputTokens: 1000,
  outputTokens: 100,
  cachedInputTokens: 600,
  cacheCreationTokens: 100,
  reasoningTokens: 50,
  usageStatus: "complete",
  models: ["test-1"],
};
const native = "01234567-abcd-4321-abcd-012345678901";

function setup(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "kestrel-usage-")));
  const homes = { t3: join(root, "t3", "userdata"), codex: join(root, "codex") };
  for (const dir of Object.values(homes)) mkdirSync(dir, { recursive: true });
  const repo = join(root, "example");
  const projects = [{ key: "KES", path: repo }];
  const db = new DatabaseSync(join(homes.t3, "statev2.sqlite"));
  db.exec(`
    CREATE TABLE projection_projects(project_id,workspace_root,deleted_at);
    CREATE TABLE orchestration_v2_projection_threads(thread_id,project_id,deleted_at);
    CREATE TABLE orchestration_v2_projection_provider_threads(provider_thread_id,driver,provider_instance_id,payload_json);
    CREATE TABLE orchestration_v2_projection_provider_turns(thread_id,provider_thread_id,started_at,completed_at,payload_json);
    INSERT INTO orchestration_v2_projection_threads VALUES ('t1','p1',NULL),('t2','p2',NULL),('removed','p1','deleted');
    INSERT INTO orchestration_v2_projection_provider_threads VALUES ('claude','claudeAgent','claudeAgent','{}');
  `);
  db.prepare("INSERT INTO projection_projects VALUES('p1',?,NULL),('p2',?,NULL)").run(
    repo,
    repo + "-private",
  );
  db.prepare(
    "INSERT INTO orchestration_v2_projection_provider_threads VALUES ('codex','codex','codex_2',?)",
  ).run(JSON.stringify({ nativeThreadRef: { nativeId: native } }));
  const insert = (usage: object | null, thread = "t1", provider = "codex", at = now) => {
    db.prepare("INSERT INTO orchestration_v2_projection_provider_turns VALUES(?,?,?,?,?)").run(
      thread,
      provider,
      at.toISOString(),
      at.toISOString(),
      JSON.stringify({ model: "ignored", tokenUsage: { usedTokens: 35000 }, turnTokenUsage: usage }),
    );
  };
  const rates = join(homes.t3, "usage-model-rates.json");
  writeFileSync(
    rates,
    JSON.stringify({
      fetchedAtMs: now.getTime(),
      document: {
        "test-1": {
          input_cost_per_token: 0.001,
          output_cost_per_token: 0.002,
          cache_read_input_token_cost: 0.0001,
          cache_creation_input_token_cost: 0.003,
        },
      },
    }),
  );
  t.after(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  return { homes, projects, insert, rates, repo, root };
}

test("turns are scoped, priced once and grouped without counting context, cache or reasoning twice", async (t) => {
  const { homes, projects, insert, repo } = setup(t);
  insert(sample);
  insert({ ...sample, models: ["unpriced"], usageStatus: "partial" }, "t1", "claude");
  insert({ ...sample, costUsd: 0.25 }, "t2");
  insert(sample, "removed");
  insert(null);
  insert({ ...sample, localCommand: true });
  insert({ ...sample, usageStatus: "unavailable" });
  insert({ ...sample, cachedInputTokens: 2000 });
  insert({ ...sample, outputTokens: -10 });
  insert(sample, "t1", "codex", new Date(now.getTime() - 2 * 86400000));
  insert(sample, "t1", "codex", new Date(now.getTime() + 1000));
  const read = () =>
    readUsage(projects, [{ project: "KES", issue: "KES-2", thread: "t1" }], 1, homes, now);
  const report = await read();
  assert.equal(report.status, "ready");
  assert.equal(report.skipped, 3);
  assert.deepEqual(report, await read());
  assert.equal(report.records.length, 2);
  assert.ok(report.records.every((row) => row.issue === "KES-2" && row.project === "KES"));
  assert.deepEqual(summarize(report.records), {
    input: 600,
    cacheRead: 1200,
    cacheWrite: 200,
    output: 200,
    reasoning: 100,
    total: 2200,
    turns: 2,
    costUsd: 0.86,
    priced: 1,
    partial: 1,
  });
  assert.equal(JSON.stringify(report).includes(repo), false);
  const other = await readUsage(
    [{ key: "OTHER", path: null }],
    [{ thread: "t2", project: "OTHER", issue: "OTHER-3" }],
    1,
    homes,
    now,
  );
  assert.equal(other.records.length, 1);
  assert.equal(other.records[0].costUsd, 0.25);
  const full = await readUsage(
    [...projects, { key: "PER", path: repo + "-private" }],
    [],
    7,
    homes,
    now,
  );
  assert.deepEqual(
    breakdown(full.records, (r) => r.project).map((r) => [r.key, r.turns]),
    [
      ["KES", 3],
      ["PER", 1],
    ],
  );
});

test("missing, unknown and incomplete prices stay distinct from explicitly free turns", async (t) => {
  const { homes, projects, insert, rates } = setup(t);
  insert(sample);
  insert({ ...sample, models: ["test-1", "test-2"] });
  const read = () => readUsage(projects, [], 30, homes, now);
  assert.equal(summarize((await read()).records).priced, 1);
  writeFileSync(rates, JSON.stringify({ document: { "test-1": { input_cost_per_token: 1 } } }));
  assert.equal(summarize((await read()).records).costUsd, null);
  writeFileSync(rates, "{");
  assert.equal(summarize((await read()).records).costUsd, null);
  insert({ ...sample, costUsd: 0 });
  assert.equal(summarize((await read()).records).costUsd, 0);
  const missing = await readUsage(projects, [], 30, { ...homes, t3: homes.codex }, now);
  assert.equal(missing.status, "missing");
  const unsupported = new DatabaseSync(join(homes.codex, "statev2.sqlite"));
  unsupported.close();
  assert.equal(
    (await readUsage(projects, [], 30, { ...homes, t3: homes.codex }, now)).status,
    "unavailable",
  );
});

test("Codex windows use the latest unexpired local report and never return session content", async (t) => {
  const { homes, projects, insert, root } = setup(t);
  insert(sample);
  const dir = join(homes.codex, "sessions", "2026", "04", "14");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `rollout-2026-04-14T09-30-00-${native}.jsonl`);
  const index = new DatabaseSync(join(homes.codex, "state_5.sqlite"));
  index.exec("CREATE TABLE threads(id,rollout_path)");
  index.prepare("INSERT INTO threads VALUES(?,?)").run(native, file);
  index.close();
  const event = (ago: number, percent: number, remaining: number) =>
    JSON.stringify({
      type: "event_msg",
      timestamp: new Date(now.getTime() - ago * 1000).toISOString(),
      payload: {
        type: "token_count",
        rate_limits: {
          limit_id: "codex",
          primary: {
            used_percent: percent,
            window_minutes: 300,
            resets_at: now.getTime() / 1000 + remaining,
          },
          secondary: { used_percent: 55, window_minutes: 10080, resets_at: now.getTime() / 1000 + 7200 },
        },
      },
    });
  writeFileSync(
    file,
    [
      event(4, 25, 3600),
      event(1, 40, 3600),
      event(2, 36, 3600),
      event(0, 133, 3600),
      event(-20, 55, 3600),
      JSON.stringify({ type: "response_item", text: "private message" }),
      "{",
    ].join("\n"),
  );
  const read = () => readUsage(projects, [], 30, homes, now);
  const report = await read();
  assert.deepEqual(
    report.limits.map((l) => [l.provider, l.minutes, l.usedPercent]),
    [
      ["codex_2", 300, 40],
      ["codex_2", 10080, 55],
    ],
  );
  assert.doesNotMatch(JSON.stringify(report), /private message|rollout|01234567/);
  writeFileSync(file, event(3, 99, -1));
  assert.deepEqual(
    (await read()).limits.map((l) => l.minutes),
    [10080],
  );
  rmSync(file);
  const outside = join(root, "other.jsonl");
  writeFileSync(outside, event(1, 50, 3000));
  symlinkSync(outside, file);
  assert.deepEqual((await read()).limits, []);
});

test("Tracker respects workspace, project moves, archives and issue links", async (t) => {
  const { root, homes, insert, repo } = setup(t);
  const original = { T3CODE_HOME: process.env.T3CODE_HOME, CODEX_HOME: process.env.CODEX_HOME };
  process.env.T3CODE_HOME = join(root, "t3");
  process.env.CODEX_HOME = homes.codex;
  const db = openDatabase(join(root, "kestrel.sqlite"));
  t.after(() => {
    db.close();
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  db.prepare("INSERT INTO workspaces(id,name,logo) VALUES('hld','HLD',NULL)").run();
  db.prepare(
    "INSERT INTO projects(key,workspace,name,icon,path,next) VALUES('KES','hld','Kestrel','kestrel',?,1)",
  ).run(repo);
  const tracker = new Tracker(db, "hld");
  const other = new Tracker(db, "personal");
  const issue = tracker.create(createIssue.parse({ project: "KES", title: "Check usage" }));
  db.prepare(
    "INSERT INTO resolution_sessions(key,thread,status,branch,started) VALUES (?,'t1','completed','sample',?)",
  ).run(issue.key, new Date().toISOString());
  insert(sample, "t1", "codex", new Date());
  assert.equal((await tracker.usage({ project: "KES" })).records[0].issue, issue.key);
  assert.throws(() => other.usage({ project: "KES" }), /not found/);
  assert.throws(() => tracker.usage({ days: 91 }));
  assert.deepEqual((await other.usage()).records, []);
  tracker.projectAction("KES", "move", "personal");
  assert.deepEqual((await tracker.usage()).records, []);
  assert.equal((await other.usage()).records.length, 1);
  other.projectAction("KES", "archive");
  assert.deepEqual((await other.usage()).records, []);
});
