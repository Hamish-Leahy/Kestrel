import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import {
  createServer,
  get,
  type IncomingHttpHeaders,
  type Server,
  type ServerResponse,
} from "node:http";
import { type TestContext, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { FactoryEventHub, type FactoryEventHubOptions } from "../src/server/factory-sse";
import type { FactorySnapshot, Workspace } from "../src/shared/model";

interface SseEvent {
  id?: string;
  event?: string;
  data?: string;
}

interface SseConnection {
  statusCode: number;
  headers: IncomingHttpHeaders;
  events: SseEvent[];
  comments: string[];
  ended: Promise<void>;
  nextEvent: (timeoutMs?: number) => Promise<SseEvent>;
  nextComment: (timeoutMs?: number) => Promise<string>;
  disconnect: () => void;
}

function makeSnapshot(workspace: Workspace, revision: number): FactorySnapshot {
  return {
    workspace,
    revision,
    updatedAt: `2026-12-29T00:00:${String(revision % 60).padStart(2, "0")}.000Z`,
    configs: [],
    cards: [],
    runs: [],
    crons: [],
    cronRuns: [],
    telemetry: {
      activeRuns: revision,
      maxConcurrency: 4,
      queuedRuns: 0,
      needsHuman: 0,
      mergeQueue: 0,
      shippedToday: 0,
      spendTodayUsd: 0,
      dailyBudgetUsd: null,
      providers: [],
    },
  };
}

async function startTestServer(
  t: TestContext,
  options: FactoryEventHubOptions,
  initialFor: (workspace: Workspace) => FactorySnapshot = (ws) => makeSnapshot(ws, 1),
) {
  const hub = new FactoryEventHub(options);
  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const ws = (url.searchParams.get("workspace") ?? "personal") as Workspace;
    hub.subscribe(ws, res, initialFor(ws));
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  assert(address && typeof address !== "string");
  const baseUrl = `http://127.0.0.1:${address.port}`;

  t.after(async () => {
    hub.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  return { hub, server, baseUrl };
}

function connectSse(t: TestContext, baseUrl: string, workspace: Workspace): Promise<SseConnection> {
  return new Promise((resolve, reject) => {
    const events: SseEvent[] = [];
    const comments: string[] = [];
    const eventWaiters: Array<(event: SseEvent) => void> = [];
    const commentWaiters: Array<(comment: string) => void> = [];
    let buffer = "";
    let resolveEnded!: () => void;
    const ended = new Promise<void>((done) => {
      resolveEnded = done;
    });

    const req = get(`${baseUrl}/api/factory/events?workspace=${workspace}`, (res) => {
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => {
        buffer += chunk;
        let boundary = buffer.indexOf("\n\n");
        while (boundary !== -1) {
          const block = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          boundary = buffer.indexOf("\n\n");

          if (!block) continue;
          if (block.startsWith(":")) {
            const comment = block.slice(1).trim();
            const waiter = commentWaiters.shift();
            if (waiter) waiter(comment);
            else comments.push(comment);
            continue;
          }

          const parsed: SseEvent = {};
          for (const line of block.split("\n")) {
            if (line.startsWith("id:")) parsed.id = line.slice(3).trim();
            else if (line.startsWith("event:")) parsed.event = line.slice(6).trim();
            else if (line.startsWith("data:")) {
              const value = line.slice(5).trimStart();
              parsed.data = parsed.data === undefined ? value : `${parsed.data}\n${value}`;
            }
          }
          const waiter = eventWaiters.shift();
          if (waiter) waiter(parsed);
          else events.push(parsed);
        }
      });
      res.on("end", resolveEnded);
      res.on("close", resolveEnded);

      const disconnect = () => {
        req.destroy();
        res.destroy();
      };
      t.after(disconnect);

      const nextEvent = (timeoutMs = 1500) => {
        const queued = events.shift();
        if (queued) return Promise.resolve(queued);
        return new Promise<SseEvent>((ok, fail) => {
          const timer = setTimeout(() => {
            const idx = eventWaiters.indexOf(onEvent);
            if (idx >= 0) eventWaiters.splice(idx, 1);
            fail(new Error(`Timed out waiting for SSE event after ${timeoutMs}ms`));
          }, timeoutMs);
          timer.unref();
          const onEvent = (event: SseEvent) => {
            clearTimeout(timer);
            ok(event);
          };
          eventWaiters.push(onEvent);
        });
      };

      const nextComment = (timeoutMs = 1500) => {
        const queued = comments.shift();
        if (queued !== undefined) return Promise.resolve(queued);
        return new Promise<string>((ok, fail) => {
          const timer = setTimeout(() => {
            const idx = commentWaiters.indexOf(onComment);
            if (idx >= 0) commentWaiters.splice(idx, 1);
            fail(new Error(`Timed out waiting for SSE comment after ${timeoutMs}ms`));
          }, timeoutMs);
          timer.unref();
          const onComment = (comment: string) => {
            clearTimeout(timer);
            ok(comment);
          };
          commentWaiters.push(onComment);
        });
      };

      resolve({
        statusCode: res.statusCode ?? 0,
        headers: res.headers,
        events,
        comments,
        ended,
        nextEvent,
        nextComment,
        disconnect,
      });
    });

    req.on("error", (error) => {
      resolveEnded();
      reject(error);
    });
  });
}

async function waitUntil(predicate: () => boolean, timeoutMs = 1000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error(`Condition not met within ${timeoutMs}ms`);
    }
    await sleep(10);
  }
}

class MockResponse extends EventEmitter {
  headersSent = false;
  destroyed = false;
  writableEnded = false;
  writableFinished = false;
  writableLength = 0;
  statusCode = 0;
  headers: Record<string, string> = {};
  chunks: string[] = [];
  failOnWrite = false;

  writeHead(statusCode: number, headers: Record<string, string> = {}) {
    this.statusCode = statusCode;
    this.headers = headers;
    this.headersSent = true;
    return this;
  }

  write(chunk: string) {
    if (this.failOnWrite) throw new Error("Simulated socket write failure");
    this.chunks.push(chunk);
    return true;
  }

  end() {
    this.writableEnded = true;
    this.writableFinished = true;
    this.emit("close");
    return this;
  }
}

test("connecting receives SSE headers and initial snapshot frame with valid JSON", async (t) => {
  const initial = makeSnapshot("personal", 7);
  const { hub, baseUrl } = await startTestServer(
    t,
    { debounceMs: 50, heartbeatMs: 60000 },
    () => initial,
  );

  const client = await connectSse(t, baseUrl, "personal");
  assert.equal(client.statusCode, 200);
  assert.equal(client.headers["content-type"], "text/event-stream; charset=utf-8");
  assert.equal(client.headers["cache-control"], "no-cache, no-transform");
  assert.equal(client.headers.connection, "keep-alive");
  assert.equal(client.headers["x-accel-buffering"], "no");
  assert.equal(hub.clientCount(), 1);
  assert.equal(hub.clientCount("personal"), 1);

  const frame = await client.nextEvent();
  assert.equal(frame.event, "snapshot");
  assert.equal(frame.id, "7");
  assert(frame.data);
  assert.deepEqual(JSON.parse(frame.data), initial);
});

test("burst of 25 rapid notify calls coalesces into a single snapshot update", async (t) => {
  const { hub, baseUrl } = await startTestServer(t, { debounceMs: 60, heartbeatMs: 60000 });
  const client = await connectSse(t, baseUrl, "personal");
  const initial = await client.nextEvent();
  assert.equal(initial.id, "1");

  let revision = 1;
  let snapshotReads = 0;
  for (let i = 0; i < 25; i++) {
    revision += 1;
    const latestRevision = revision;
    hub.notify("personal", (ws) => {
      snapshotReads += 1;
      return makeSnapshot(ws, latestRevision);
    });
  }

  const update = await client.nextEvent();
  assert.equal(update.event, "snapshot");
  assert.equal(update.id, "26");
  assert.deepEqual(JSON.parse(update.data ?? ""), makeSnapshot("personal", 26));

  await sleep(120);
  assert.equal(snapshotReads, 1);
  assert.equal(client.events.length, 0);

  hub.notify("personal", (ws) => {
    snapshotReads += 1;
    return makeSnapshot(ws, 27);
  });
  const secondUpdate = await client.nextEvent();
  assert.equal(secondUpdate.id, "27");
  assert.equal(snapshotReads, 2);
});

test("workspaces with zero subscribers never invoke snapshotFor", async (t) => {
  const { hub, baseUrl } = await startTestServer(t, { debounceMs: 30, heartbeatMs: 60000 });

  const requested: Workspace[] = [];
  hub.notify("personal", (ws) => {
    requested.push(ws);
    return makeSnapshot(ws, 2);
  });
  hub.notify("all", (ws) => {
    requested.push(ws);
    return makeSnapshot(ws, 3);
  });

  await sleep(80);
  assert.equal(requested.length, 0);

  const personalClient = await connectSse(t, baseUrl, "personal");
  await personalClient.nextEvent();

  hub.notify("team", (ws) => {
    requested.push(ws);
    return makeSnapshot(ws, 4);
  });
  await sleep(80);
  assert.equal(requested.length, 0);

  hub.notify("all", (ws) => {
    requested.push(ws);
    return makeSnapshot(ws, 5);
  });
  const update = await personalClient.nextEvent();
  assert.equal(update.id, "5");
  assert.deepEqual(requested, ["personal"]);
});

test("notify isolates workspaces and broadcasts all to each subscribed workspace", async (t) => {
  const { hub, baseUrl } = await startTestServer(t, { debounceMs: 30, heartbeatMs: 60000 });

  const personalClient = await connectSse(t, baseUrl, "personal");
  const teamClient = await connectSse(t, baseUrl, "team");
  await personalClient.nextEvent();
  await teamClient.nextEvent();

  hub.notify("team", (ws) => makeSnapshot(ws, 10));
  const teamUpdate = await teamClient.nextEvent();
  assert.equal(teamUpdate.id, "10");
  assert.equal(JSON.parse(teamUpdate.data ?? "").workspace, "team");

  await sleep(70);
  assert.equal(personalClient.events.length, 0);

  hub.notify("all", (ws) => makeSnapshot(ws, ws === "personal" ? 20 : 30));
  const [personalAll, teamAll] = await Promise.all([personalClient.nextEvent(), teamClient.nextEvent()]);
  assert.equal(personalAll.id, "20");
  assert.equal(JSON.parse(personalAll.data ?? "").workspace, "personal");
  assert.equal(teamAll.id, "30");
  assert.equal(JSON.parse(teamAll.data ?? "").workspace, "team");
});

test("disconnecting a client cleans up clientCount and prevents further snapshot reads", async (t) => {
  const { hub, baseUrl } = await startTestServer(t, { debounceMs: 40, heartbeatMs: 60000 });

  const client = await connectSse(t, baseUrl, "personal");
  await client.nextEvent();
  assert.equal(hub.clientCount(), 1);
  assert.equal(hub.clientCount("personal"), 1);

  let reads = 0;
  hub.notify("personal", (ws) => {
    reads += 1;
    return makeSnapshot(ws, 2);
  });

  client.disconnect();
  await waitUntil(() => hub.clientCount() === 0);
  assert.equal(hub.clientCount("personal"), 0);

  await sleep(90);
  assert.equal(reads, 0);

  hub.notify("personal", (ws) => {
    reads += 1;
    return makeSnapshot(ws, 3);
  });
  await sleep(80);
  assert.equal(reads, 0);
});

test("maxClients evicts the oldest client cleanly while keeping newer subscribers active", async (t) => {
  const { hub, baseUrl } = await startTestServer(t, {
    debounceMs: 30,
    heartbeatMs: 60000,
    maxClients: 2,
  });

  const first = await connectSse(t, baseUrl, "personal");
  await first.nextEvent();
  const second = await connectSse(t, baseUrl, "personal");
  await second.nextEvent();
  assert.equal(hub.clientCount(), 2);

  const third = await connectSse(t, baseUrl, "personal");
  await third.nextEvent();
  await first.ended;
  assert.equal(hub.clientCount(), 2);

  hub.notify("personal", (ws) => makeSnapshot(ws, 9));
  const [secondUpdate, thirdUpdate] = await Promise.all([second.nextEvent(), third.nextEvent()]);
  assert.equal(secondUpdate.id, "9");
  assert.equal(thirdUpdate.id, "9");
  assert.equal(first.events.length, 0);
});

test("heartbeat sends ping comments at the configured interval", async (t) => {
  const { baseUrl } = await startTestServer(t, { debounceMs: 50, heartbeatMs: 40 });
  const client = await connectSse(t, baseUrl, "personal");
  await client.nextEvent();

  const ping = await client.nextComment(500);
  assert.equal(ping, "ping");
});

test("close terminates open streams, cancels pending notifies, and rejects new subscriptions", async (t) => {
  const { hub, baseUrl } = await startTestServer(t, { debounceMs: 60, heartbeatMs: 40 });

  const first = await connectSse(t, baseUrl, "personal");
  const second = await connectSse(t, baseUrl, "team");
  await first.nextEvent();
  await second.nextEvent();
  assert.equal(hub.clientCount(), 2);

  let readsAfterClose = 0;
  hub.notify("all", (ws) => {
    readsAfterClose += 1;
    return makeSnapshot(ws, 99);
  });

  hub.close();
  hub.close();
  assert.equal(hub.clientCount(), 0);
  assert.equal(hub.clientCount("personal"), 0);
  assert.equal(hub.clientCount("team"), 0);

  await Promise.all([first.ended, second.ended]);
  await sleep(100);
  assert.equal(readsAfterClose, 0);

  const rejected = await connectSse(t, baseUrl, "personal");
  assert.equal(rejected.statusCode, 503);
  await rejected.ended;
  assert.equal(hub.clientCount(), 0);
});

test("broken or already-ended responses are pruned automatically without breaking healthy clients", async (t) => {
  const hub = new FactoryEventHub({ debounceMs: 25, heartbeatMs: 60000 });
  t.after(() => hub.close());

  const broken = new MockResponse();
  const ended = new MockResponse();
  const healthy = new MockResponse();

  hub.subscribe("personal", broken as unknown as ServerResponse, makeSnapshot("personal", 1));
  hub.subscribe("personal", ended as unknown as ServerResponse, makeSnapshot("personal", 1));
  hub.subscribe("personal", healthy as unknown as ServerResponse, makeSnapshot("personal", 1));
  assert.equal(hub.clientCount("personal"), 3);

  ended.writableEnded = true;
  broken.failOnWrite = true;

  hub.notify("personal", (ws) => makeSnapshot(ws, 2));
  await sleep(60);

  assert.equal(hub.clientCount("personal"), 1);
  assert.equal(ended.chunks.length, 1);
  assert.equal(broken.chunks.length, 1);
  assert.equal(healthy.chunks.length, 2);
  assert(healthy.chunks[1].includes("id: 2\nevent: snapshot\ndata: "));
});

test("returned unsubscribe and response error events detach listeners and stop writes", async (t) => {
  const hub = new FactoryEventHub({ debounceMs: 25, heartbeatMs: 60000 });
  t.after(() => hub.close());

  const manual = new MockResponse();
  const errored = new MockResponse();

  const unsubscribe = hub.subscribe(
    "personal",
    manual as unknown as ServerResponse,
    makeSnapshot("personal", 1),
  );
  hub.subscribe("personal", errored as unknown as ServerResponse, makeSnapshot("personal", 1));
  assert.equal(hub.clientCount("personal"), 2);

  unsubscribe();
  unsubscribe();
  assert.equal(hub.clientCount("personal"), 1);
  assert.equal(manual.listenerCount("close"), 0);
  assert.equal(manual.listenerCount("error"), 0);

  errored.emit("error", new Error("ECONNRESET"));
  assert.equal(hub.clientCount("personal"), 0);
  assert.equal(errored.listenerCount("close"), 0);
  assert.equal(errored.listenerCount("error"), 0);

  let reads = 0;
  hub.notify("personal", (ws) => {
    reads += 1;
    return makeSnapshot(ws, 2);
  });
  await sleep(60);
  assert.equal(reads, 0);
  assert.equal(manual.chunks.length, 1);
  assert.equal(errored.chunks.length, 1);
});

test("drops stalled clients whose writableLength exceeds 1 MB while keeping healthy clients", async (t) => {
  const hub = new FactoryEventHub({ debounceMs: 20, heartbeatMs: 60000 });
  t.after(() => hub.close());

  const stalled = new MockResponse();
  const atCap = new MockResponse();
  const healthy = new MockResponse();

  hub.subscribe("personal", stalled as unknown as ServerResponse, makeSnapshot("personal", 1));
  hub.subscribe("personal", atCap as unknown as ServerResponse, makeSnapshot("personal", 1));
  hub.subscribe("personal", healthy as unknown as ServerResponse, makeSnapshot("personal", 1));
  assert.equal(hub.clientCount("personal"), 3);

  stalled.writableLength = 1024 * 1024 + 1;
  atCap.writableLength = 1024 * 1024;
  healthy.writableLength = 0;

  hub.notify("personal", (ws) => makeSnapshot(ws, 2));
  await sleep(50);

  assert.equal(hub.clientCount("personal"), 2);
  assert.equal(stalled.writableEnded, true);
  assert.equal(stalled.chunks.length, 1);
  assert.equal(stalled.listenerCount("close"), 0);
  assert.equal(stalled.listenerCount("error"), 0);
  assert.equal(atCap.writableEnded, false);
  assert.equal(atCap.chunks.length, 2);
  assert.equal(healthy.writableEnded, false);
  assert.equal(healthy.chunks.length, 2);

  // Also drops stalled clients on heartbeat frames without buffering pings.
  const hbHub = new FactoryEventHub({ debounceMs: 50, heartbeatMs: 25 });
  t.after(() => hbHub.close());
  const stalledHb = new MockResponse();
  hbHub.subscribe("personal", stalledHb as unknown as ServerResponse, makeSnapshot("personal", 1));
  stalledHb.writableLength = 1024 * 1024 + 1;
  await waitUntil(() => hbHub.clientCount("personal") === 0, 500);
  assert.equal(stalledHb.writableEnded, true);
  assert.equal(stalledHb.chunks.length, 1);
});
