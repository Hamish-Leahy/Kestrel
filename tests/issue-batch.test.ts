import assert from "node:assert/strict";
import { createServer } from "node:http";
import { type TestContext, test } from "node:test";
import { stopIssues } from "../src/server/stop";
import { openDatabase } from "../src/server/storage";
import { refreshSession } from "../src/server/t3";
import { T3Access } from "../src/server/t3-access";
import { Tracker } from "../src/server/tracker";
import { createIssue, type Issue, issueBatch, type StopTarget } from "../src/shared/model";
import { addTeam } from "./team";

function setup(t: TestContext) {
  const db = openDatabase(":memory:");
  addTeam(db);
  t.after(() => db.close());
  const tracker = new Tracker(db, "team");
  tracker.clearExamples();
  const create = (title: string, extra: Partial<Issue> = {}) =>
    tracker.create(createIssue.parse({ title, project: "KES", ...extra }));
  return { db, tracker, create };
}
const ref = ({ key, version }: Issue) => ({ key, version });

test("archive, restore and delete check the entire selection and preserve unrelated data", (t) => {
  const { tracker, db, create } = setup(t);
  const plan = tracker.createPlan({ title: "Keep this plan" });
  const { issue: parent } = tracker.promotePlan({ id: plan.id, version: plan.version, project: "KES" });
  const child = create("Child", { parent: parent.key, status: "In progress" });
  const other = create("Other", { parent: parent.key, blockedBy: child.key, project: "INF" });
  const issues = [ref(parent), ref(child)];
  assert.throws(() => issueBatch.parse({ action: "delete", confirmation: "DELETE 1", issues }));
  assert.throws(() => issueBatch.parse({ action: "archive", issues: [ref(child), ref(child)] }));
  assert.throws(
    () =>
      tracker.batchIssues({ action: "archive", issues: [ref(parent), { key: "PER-1", version: 1 }] }),
    /not found/,
  );
  assert.equal(tracker.get(parent.key).archived, false);
  tracker.batchIssues({ action: "archive", issues });
  assert.equal(tracker.get(child.key).archived, true);
  assert.equal(tracker.get(child.key).status, "In progress");
  assert.equal(tracker.get(other.key).archived, false);
  tracker.batchIssues({ action: "restore", issues: issues.map(({ key }) => ref(tracker.get(key))) });
  assert.equal(tracker.detail(child.key).events.at(-1)?.body, "Restored this issue");
  tracker.comment({ key: child.key, body: "Evidence" });
  tracker.link(parent.key, "sha", false);
  const remove = (last: Issue) =>
    tracker.batchIssues({
      action: "delete",
      confirmation: "DELETE 2",
      issues: [ref(tracker.get(parent.key)), ref(last)],
    });
  assert.throws(() => remove(child), /changed elsewhere/);
  assert.equal(tracker.links("KES").length, 1);
  remove(tracker.get(child.key));
  assert.equal(tracker.links("KES").length, 0);
  assert.throws(() => tracker.get(parent.key), /not found/);
  assert.throws(() => tracker.get(child.key), /not found/);
  assert.equal(tracker.get(other.key).parent, null);
  assert.equal(tracker.get(other.key).blockedBy, null);
  assert.equal(tracker.get(other.key).version, other.version + 1);
  assert.equal(tracker.plan(plan.id).issue, null);
  assert.equal(tracker.plan(plan.id).title, plan.title);
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
});

test("force stop pauses merges, unassigns queued and claimed issues, and rejects stale targets", async (t) => {
  const { db, tracker, create } = setup(t);
  const queued = create("Queued", { assignee: "AI" });
  const claimed = new Tracker(db, "team", "Test agent").create(
    createIssue.parse({ project: "KES", title: "Claimable", assignee: "AI" }),
  );
  const claim = tracker.claim()?.issue;
  assert.ok(claim && claim.key === claimed.key);
  const merge = create("Merge", { status: "In review" });
  db.prepare(
    "INSERT INTO pull_requests(key,repo,branch,sha,status,message) VALUES(?,'org/test','branch','sha','Waiting','')",
  ).run(merge.key);
  const targets: StopTarget[] = [
    { ...ref(queued), target: "queue" },
    { ...ref(claim), target: "claim" },
    { ...ref(merge), target: "merge" },
  ];
  const stop = (items: StopTarget[]) =>
    stopIssues(tracker, items, async () => assert.fail("No T3 access needed"));
  await assert.rejects(stop([...targets, { ...ref(create("Unselected")), target: "queue" }]), /changed/);
  assert.throws(
    () => tracker.batchIssues({ action: "delete", confirmation: "DELETE 1", issues: [ref(merge)] }),
    /Force stop/,
  );
  db.prepare("UPDATE pull_requests SET lease=?").run(Date.now() + 30000);
  await assert.rejects(stop(targets), /progress/);
  assert.equal(tracker.get(queued.key).jobStatus, "Queued");
  assert.ok(tracker.get(claim.key).agent);
  db.exec("UPDATE pull_requests SET lease=0");
  assert.deepEqual(await stop(targets), { failures: [] });
  assert.equal(tracker.get(merge.key).prStatus, "Needs attention");
  assert.equal(tracker.get(merge.key).status, "In review");
  assert.equal(tracker.get(queued.key).jobStatus, null);
  assert.equal(tracker.get(queued.key).assignee, "Unassigned");
  assert.equal(tracker.get(claim.key).agent, null);
  assert.equal(tracker.claim(), null);
});

// A local fake implements the MCP authorization handshake and just the two T3 tools we need.
async function fakeT3(t: TestContext) {
  const interrupts: object[] = [];
  const thread = {
    threadId: "mcp:test",
    branch: "kestrel/test",
    activeRunId: "run-1" as string | null,
    latestRunId: "run-1",
    status: "running",
  };
  const server = createServer(async (req, res) => {
    const json = (body: object) => {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify(body));
    };
    let raw = "";
    for await (const chunk of req) raw += chunk;
    if (req.url === "/.well-known/oauth-protected-resource/mcp")
      return json({
        resource: `${origin}/mcp`,
        authorization_servers: [origin],
        scopes_supported: ["orchestration:read", "orchestration:operate"],
      });
    if (req.url === "/.well-known/oauth-authorization-server")
      return json({
        issuer: origin,
        authorization_endpoint: `${origin}/authorize`,
        token_endpoint: `${origin}/token`,
        registration_endpoint: `${origin}/register`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"],
      });
    if (req.url === "/register") return json({ ...JSON.parse(raw), client_id: "test-client" });
    if (req.url === "/token") {
      const form = new URLSearchParams(raw);
      assert.equal(form.get("code"), "test-code");
      assert.ok(form.get("code_verifier"));
      return json({ access_token: "example", token_type: "Bearer" });
    }
    if (req.url !== "/mcp") {
      res.writeHead(404).end();
      return;
    }
    if (req.headers.authorization !== "Bearer example") {
      res
        .writeHead(401, {
          "WWW-Authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`,
        })
        .end();
      return;
    }
    if (req.method !== "POST") {
      res.writeHead(405).end();
      return;
    }
    const { id, method, params } = JSON.parse(raw);
    const reply = (result: object) => json({ jsonrpc: "2.0", id, result });
    if (method === "initialize")
      return reply({
        protocolVersion: params.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: "fake-t3", version: "1" },
      });
    if (method === "notifications/initialized") {
      res.writeHead(202).end();
      return;
    }
    if (params.name === "t3_thread_read") return reply({ content: [], structuredContent: { thread } });
    assert.equal(params.name, "t3_thread_interrupt");
    interrupts.push(params.arguments);
    thread.activeRunId = null;
    thread.status = "interrupted";
    reply({ content: [], structuredContent: { ...params.arguments, status: "interrupt_requested" } });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const origin = `http://127.0.0.1:${address.port}`;
  const access = new T3Access(4393);
  return { connect: () => access.connect(new URL("/mcp", origin)), access, thread, interrupts, origin };
}

test("a shared T3 run requires the whole group and a verified thread, branch and stop", async (t) => {
  const { db, tracker, create } = setup(t);
  const a = create("Lead", { status: "In progress" });
  const b = create("Peer", { status: "In progress" });
  const { connect, access, thread, interrupts, origin } = await fakeT3(t);
  db.prepare(
    "INSERT INTO resolution_sessions(key,thread,branch,started,status) VALUES(?,?,?,'now','running')",
  ).run(a.key, thread.threadId, thread.branch);
  for (const i of [a, b])
    db.prepare(
      "INSERT INTO pull_requests(key,repo,branch,sha,status,message,resolvingKey) VALUES(?,'org/test','branch','sha','Resolving','',?)",
    ).run(i.key, a.key);
  const targets: StopTarget[] = [a, b].map((i) => ({ ...ref(i), target: "session" }));
  assert.throws(
    () => tracker.batchIssues({ action: "delete", issues: [ref(a)], confirmation: "DELETE 1" }),
    /Force stop/,
  );
  await assert.rejects(stopIssues(tracker, targets.slice(1), connect), /shares/);
  const start = await stopIssues(tracker, targets, connect);
  assert.ok("authorize" in start);
  const params = new URL(start.authorize).searchParams;
  assert.ok(params.get("code_challenge"));
  assert.equal(params.get("redirect_uri"), "http://127.0.0.1:4393/api/t3-callback");
  await assert.rejects(access.finish(new URLSearchParams({ code: "bad", state: "wrong" })), /invalid/);
  const callback = new URLSearchParams({
    iss: origin,
    code: "test-code",
    state: params.get("state") ?? "",
  });
  await access.finish(callback);
  await assert.rejects(access.finish(callback), /invalid/);
  const branch = thread.branch;
  thread.branch = "other";
  const mismatch = await stopIssues(tracker, targets, connect);
  assert.ok("failures" in mismatch && mismatch.failures.length === 2);
  assert.deepEqual(interrupts, []);
  thread.branch = branch;
  let finish!: (result: string) => void;
  const stale = refreshSession(
    tracker,
    a.key,
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const original = JSON.stringify({ thread });
  assert.deepEqual(await stopIssues(tracker, targets, connect), { failures: [] });
  finish(original);
  await stale;
  assert.deepEqual(interrupts, [{ threadId: thread.threadId, runId: "run-1", stop: true }]);
  assert.equal(tracker.get(a.key).sessionStatus, "Stopped");
  for (const i of [a, b]) {
    assert.equal(tracker.get(i.key).resolvingKey, null);
    assert.equal(tracker.get(i.key).prStatus, "Needs attention");
  }
});
