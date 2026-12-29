import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { mcpServer } from "../src/server/mcp-tools";
import { openDatabase } from "../src/server/storage";
import { Tracker } from "../src/server/tracker";
import { createIssue, type Issue } from "../src/shared/model";
import { addTeam } from "./team";

async function setup(t: TestContext) {
  const db = openDatabase(":memory:");
  addTeam(db);
  const tracker = new Tracker(db, "team");
  tracker.clearExamples();
  const server = mcpServer(db);
  const client = new Client({ name: "batch-test", version: "1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  t.after(async () => {
    await client.close();
    await server.close();
    db.close();
  });
  const call = async (items: unknown[], workspace = "team") => {
    const response = await client.callTool({ name: "create_issues", arguments: { workspace, items } });
    const text = (response.content as { text: string }[])[0]?.text ?? "";
    return {
      error: response.isError ? text : undefined,
      data: response.structuredContent as { keys: string[]; issues: Issue[] } | undefined,
    };
  };
  // Everything a rolled-back batch could have touched.
  const snapshot = () => ({
    issues: db.prepare("SELECT key FROM issues ORDER BY key").all(),
    events: db.prepare("SELECT count(*) n FROM events").get(),
    next: db.prepare("SELECT key,next FROM projects ORDER BY key").all(),
    revision: db.prepare("SELECT revision FROM settings").get(),
    jobs: db.prepare("SELECT key FROM ai_jobs ORDER BY key").all(),
  });
  return { db, tracker, call, snapshot };
}

test("create_issues returns keys and issues in input order across projects", async (t) => {
  const { tracker, call } = await setup(t);
  const { error, data } = await call([
    { project: "WEB", title: "First" },
    {
      project: "KES",
      title: "Second",
      labels: ["Bug", "Bug", "UI"],
      priority: "High",
      assignee: "AI",
      reviewer: "Sam",
    },
    { project: "WEB", title: "Third", assignee: "AI" },
    { project: "kes", title: "Fourth", status: "Backlog" },
  ]);
  assert.equal(error, undefined);
  assert.deepEqual(data?.keys, ["WEB-1", "KES-1", "WEB-2", "KES-2"]);
  assert.deepEqual(
    data?.issues.map((i) => [i.key, i.title]),
    [
      ["WEB-1", "First"],
      ["KES-1", "Second"],
      ["WEB-2", "Third"],
      ["KES-2", "Fourth"],
    ],
  );
  const [first, second, third, fourth] = data?.issues ?? [];
  assert.equal(first.status, "Todo");
  assert.equal(first.priority, "None");
  assert.equal(first.assignee, "Unassigned");
  assert.deepEqual(first.labels, []);
  assert.deepEqual(second.labels, ["Bug", "UI"]);
  assert.equal(second.priority, "High");
  assert.equal(second.reviewer, "Sam");
  assert.equal(third.reviewer, tracker.settings().name);
  assert.equal(fourth.status, "Backlog");
  for (const issue of data?.issues ?? []) {
    assert.deepEqual(tracker.get(issue.key), issue);
    const events = tracker.detail(issue.key).events;
    assert.deepEqual(
      events.map((e) => [e.kind, e.body]),
      [["created", "Created this issue"]],
    );
    assert.equal(events[0].actor, "AI · batch-test");
  }
});

test("create_issues accepts 1 and 25 items and rejects 0 and 26 without writing", async (t) => {
  const { call, snapshot } = await setup(t);
  const items = (count: number) =>
    Array.from({ length: count }, (_, i) => ({ project: "INF", title: `T${i + 1}` }));
  assert.deepEqual((await call(items(1))).data?.keys, ["INF-1"]);
  const many = await call(items(25));
  assert.deepEqual(
    many.data?.keys,
    Array.from({ length: 25 }, (_, i) => `INF-${i + 2}`),
  );
  assert.deepEqual(
    many.data?.issues.map((i) => i.title),
    items(25).map((i) => i.title),
  );
  const before = snapshot();
  for (const count of [0, 26]) {
    const { error } = await call(items(count));
    assert.ok(error, `${count} items should fail`);
    assert.deepEqual(snapshot(), before);
  }
});

test("create_issues writes nothing when any item fails validation", async (t) => {
  const { tracker, db, call, snapshot } = await setup(t);
  const parent = tracker.create(createIssue.parse({ project: "KES", title: "Parent" }));
  const archived = tracker.create(createIssue.parse({ project: "KES", title: "Archived" }));
  tracker.batchIssues({ action: "archive", issues: [{ key: archived.key, version: archived.version }] });
  const personal = new Tracker(db, "personal").create(
    createIssue.parse({ project: "PER", title: "Other space" }),
  );
  const ok = { project: "KES", title: "Valid", parent: parent.key };
  const cases: [string, Record<string, unknown>, RegExp][] = [
    ["unknown field", { project: "WEB", title: "Bad", color: "red" }, /color/],
    ["empty title", { project: "WEB", title: " " }, /title/],
    ["unknown project", { project: "NOPE", title: "Bad" }, /^Item 2: Project not found/],
    ["other workspace project", { project: "PER", title: "Bad" }, /^Item 2: Project not found/],
    [
      "missing parent",
      { project: "WEB", title: "Bad", parent: "KES-99" },
      /^Item 2: Issue KES-99 not found/,
    ],
    [
      "other workspace blocker",
      { project: "WEB", title: "Bad", blockedBy: personal.key },
      /^Item 2: Issue PER-1 not found/,
    ],
    [
      "archived parent",
      { project: "WEB", title: "Bad", parent: archived.key },
      /^Item 2: Restore or remove/,
    ],
    [
      "archived blocker",
      { project: "WEB", title: "Bad", blockedBy: archived.key },
      /^Item 2: Restore or remove/,
    ],
    // KES-3 is the key item 1 would get; later items cannot reference earlier ones.
    [
      "key from this batch",
      { project: "WEB", title: "Bad", parent: "KES-3" },
      /^Item 2: Issue KES-3 not found/,
    ],
  ];
  const before = snapshot();
  for (const [name, item, message] of cases) {
    const { error } = await call([ok, item, { project: "INF", title: "After" }]);
    assert.match(error ?? "", message, name);
    assert.deepEqual(snapshot(), before, name);
  }
  assert.deepEqual((await call([ok])).data?.keys, ["KES-3"]);
});

test("create_issues rolls back every write when the database fails mid-batch", async (t) => {
  const { db, call, snapshot } = await setup(t);
  db.exec(`CREATE TRIGGER fail BEFORE INSERT ON issues WHEN NEW.title='Boom'
    BEGIN SELECT RAISE(ABORT,'boom'); END`);
  const before = snapshot();
  const { error } = await call([
    { project: "KES", title: "Written first", assignee: "AI" },
    { project: "WEB", title: "Boom" },
    { project: "INF", title: "Never reached" },
  ]);
  assert.equal(error, "Local operation failed. Inspect the Kestrel database and retry.");
  assert.deepEqual(snapshot(), before);
});

test("create_issues respects disabled MCP writes", async (t) => {
  const { db, call, snapshot } = await setup(t);
  const setWrites = (on: boolean) =>
    db.prepare("UPDATE settings SET options=json_set(options,'$.aiWrites',json(?))").run(String(on));
  setWrites(false);
  const before = snapshot();
  const denied = await call([{ project: "KES", title: "Denied" }]);
  assert.equal(denied.error, "MCP writes are disabled in Settings");
  assert.deepEqual(snapshot(), before);
  setWrites(true);
  assert.deepEqual((await call([{ project: "KES", title: "Allowed" }])).data?.keys, ["KES-1"]);
});

test("AI assignments queue T3 jobs only for local batches and roll back with them", async (t) => {
  const { db, tracker, call, snapshot } = await setup(t);
  const jobs = () =>
    db
      .prepare("SELECT key FROM ai_jobs ORDER BY key")
      .all()
      .map((r) => r.key);
  const viaMcp = await call([{ project: "KES", title: "Agent", assignee: "AI" }]);
  assert.equal(viaMcp.data?.issues[0].reviewer, tracker.settings().name);
  assert.deepEqual(jobs(), []);

  const local = tracker.createMany([
    { project: "WEB", title: "Queued", assignee: "AI" },
    { project: "INF", title: "Manual" },
  ]);
  assert.deepEqual(
    local.map((i) => i.key),
    ["WEB-1", "INF-1"],
  );
  assert.deepEqual(jobs(), ["WEB-1"]);

  const before = snapshot();
  assert.throws(
    () =>
      tracker.createMany([
        { project: "WEB", title: "Would queue", assignee: "AI" },
        { project: "WEB", title: "Bad", parent: "WEB-99" },
      ]),
    (error: Error & { status?: number }) => error.status === 404 && /^Item 2:/.test(error.message),
  );
  db.exec(`CREATE TRIGGER fail BEFORE INSERT ON issues WHEN NEW.title='Boom'
    BEGIN SELECT RAISE(ABORT,'boom'); END`);
  assert.throws(
    () =>
      tracker.createMany([
        { project: "WEB", title: "Would queue", assignee: "AI" },
        { project: "WEB", title: "Boom" },
      ]),
    /boom/,
  );
  assert.deepEqual(snapshot(), before);
});
