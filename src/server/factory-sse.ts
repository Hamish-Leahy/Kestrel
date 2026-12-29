import type { ServerResponse } from "node:http";
import type { FactorySnapshot, Workspace } from "../shared/model";

export interface FactoryEventHubOptions {
  debounceMs?: number;
  heartbeatMs?: number;
  maxClients?: number;
}

type SnapshotProvider = (workspace: Workspace) => FactorySnapshot;

interface Client {
  workspace: Workspace;
  res: ServerResponse;
  onDispose: () => void;
}

interface PendingFlush {
  timer: ReturnType<typeof setTimeout>;
  snapshotFor: SnapshotProvider;
}

const DEFAULT_DEBOUNCE_MS = 150;
const DEFAULT_HEARTBEAT_MS = 25000;
const DEFAULT_MAX_CLIENTS = 32;
const MAX_BACKPRESSURE_BYTES = 1024 * 1024;
const HEARTBEAT_FRAME = ": ping\n\n";
const SSE_HEADERS = {
  "Content-Type": "text/event-stream; charset=utf-8",
  "Cache-Control": "no-cache, no-transform",
  Connection: "keep-alive",
  "X-Accel-Buffering": "no",
} as const;

const noop = () => {};

function normalizeInt(value: number | undefined, fallback: number, min: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.floor(value));
}

function isWritable(res: ServerResponse): boolean {
  return !res.destroyed && !res.writableEnded && !res.writableFinished;
}

function formatSnapshot(snapshot: FactorySnapshot): string {
  return `id: ${snapshot.revision}\nevent: snapshot\ndata: ${JSON.stringify(snapshot)}\n\n`;
}

function endResponse(res: ServerResponse, statusCode?: number): void {
  if (!isWritable(res)) return;
  try {
    if (statusCode !== undefined && !res.headersSent) {
      res.writeHead(statusCode, { "Cache-Control": "no-store" });
    }
    res.end();
  } catch {}
}

export class FactoryEventHub {
  private readonly debounceMs: number;
  private readonly heartbeatMs: number;
  private readonly maxClients: number;
  private readonly clients = new Set<Client>();
  private readonly byWorkspace = new Map<Workspace, Set<Client>>();
  private readonly pending = new Map<Workspace, PendingFlush>();
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private closed = false;

  constructor(options: FactoryEventHubOptions = {}) {
    this.debounceMs = normalizeInt(options.debounceMs, DEFAULT_DEBOUNCE_MS, 0);
    this.heartbeatMs = normalizeInt(options.heartbeatMs, DEFAULT_HEARTBEAT_MS, 0);
    this.maxClients = normalizeInt(options.maxClients, DEFAULT_MAX_CLIENTS, 1);
  }

  subscribe(workspace: Workspace, res: ServerResponse, initial: FactorySnapshot): () => void {
    if (this.closed) {
      endResponse(res, 503);
      return noop;
    }
    if (!isWritable(res)) return noop;

    this.pruneDeadClients();
    while (this.clients.size >= this.maxClients) {
      const oldest = this.clients.values().next().value;
      if (!oldest) break;
      this.dropClient(oldest, true);
    }

    const client: Client = {
      workspace,
      res,
      onDispose: () => this.dropClient(client, false),
    };

    this.clients.add(client);
    let bucket = this.byWorkspace.get(workspace);
    if (!bucket) {
      bucket = new Set();
      this.byWorkspace.set(workspace, bucket);
    }
    bucket.add(client);

    res.on("close", client.onDispose);
    res.on("error", client.onDispose);

    try {
      res.writeHead(200, SSE_HEADERS);
      res.write(formatSnapshot(initial));
    } catch {
      this.dropClient(client, false);
      return noop;
    }

    if (!this.clients.has(client) || !isWritable(res)) {
      this.dropClient(client, false);
      return noop;
    }

    this.ensureHeartbeat();

    return client.onDispose;
  }

  notify(workspace: Workspace | "all", snapshotFor: SnapshotProvider): void {
    if (this.closed) return;
    if (workspace === "all") {
      for (const target of [...this.byWorkspace.keys()]) {
        this.schedule(target, snapshotFor);
      }
      return;
    }
    this.schedule(workspace, snapshotFor);
  }

  clientCount(workspace?: Workspace): number {
    this.pruneDeadClients();
    if (workspace === undefined) return this.clients.size;
    return this.byWorkspace.get(workspace)?.size ?? 0;
  }

  close(): void {
    this.closed = true;
    this.stopHeartbeat();
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
    }
    this.pending.clear();
    for (const client of [...this.clients]) {
      this.dropClient(client, true);
    }
    this.byWorkspace.clear();
  }

  private schedule(workspace: Workspace, snapshotFor: SnapshotProvider): void {
    if (!this.pruneWorkspace(workspace)) return;

    const existing = this.pending.get(workspace);
    if (existing) {
      existing.snapshotFor = snapshotFor;
      return;
    }

    const timer = setTimeout(() => {
      this.flush(workspace);
    }, this.debounceMs);
    timer.unref();
    this.pending.set(workspace, { timer, snapshotFor });
  }

  private flush(workspace: Workspace): void {
    const entry = this.pending.get(workspace);
    if (!entry) return;
    this.pending.delete(workspace);

    if (this.closed) return;
    const bucket = this.pruneWorkspace(workspace);
    if (!bucket) return;

    let snapshot: FactorySnapshot;
    try {
      snapshot = entry.snapshotFor(workspace);
    } catch (error) {
      console.error(
        "Factory SSE snapshot failed",
        error instanceof Error ? error.message : String(error),
      );
      return;
    }

    const frame = formatSnapshot(snapshot);
    for (const client of [...bucket]) {
      this.writeFrame(client, frame);
    }
  }

  private sendHeartbeat(): void {
    if (this.closed) return;
    for (const client of [...this.clients]) {
      this.writeFrame(client, HEARTBEAT_FRAME);
    }
  }

  private writeFrame(client: Client, frame: string): void {
    if (!isWritable(client.res)) {
      this.dropClient(client, false);
      return;
    }
    if (client.res.writableLength > MAX_BACKPRESSURE_BYTES) {
      this.dropClient(client, true);
      return;
    }
    try {
      client.res.write(frame);
    } catch {
      this.dropClient(client, false);
    }
  }

  private pruneWorkspace(workspace: Workspace): Set<Client> | null {
    const bucket = this.byWorkspace.get(workspace);
    if (!bucket) return null;
    for (const client of [...bucket]) {
      if (!isWritable(client.res)) this.dropClient(client, false);
    }
    const active = this.byWorkspace.get(workspace);
    return active && active.size > 0 ? active : null;
  }

  private pruneDeadClients(): void {
    for (const client of [...this.clients]) {
      if (!isWritable(client.res)) this.dropClient(client, false);
    }
  }

  private dropClient(client: Client, end: boolean): void {
    if (!this.clients.delete(client)) return;

    const bucket = this.byWorkspace.get(client.workspace);
    if (bucket) {
      bucket.delete(client);
      if (bucket.size === 0) {
        this.byWorkspace.delete(client.workspace);
        const pending = this.pending.get(client.workspace);
        if (pending) {
          clearTimeout(pending.timer);
          this.pending.delete(client.workspace);
        }
      }
    }

    if (this.clients.size === 0) {
      this.stopHeartbeat();
    }

    if (end) {
      endResponse(client.res);
    }

    client.res.removeListener("close", client.onDispose);
    client.res.removeListener("error", client.onDispose);
  }

  private ensureHeartbeat(): void {
    if (this.heartbeatTimer || this.heartbeatMs === 0 || this.closed) return;
    this.heartbeatTimer = setInterval(() => {
      this.sendHeartbeat();
    }, this.heartbeatMs);
    this.heartbeatTimer.unref();
  }

  private stopHeartbeat(): void {
    if (!this.heartbeatTimer) return;
    clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
  }
}
