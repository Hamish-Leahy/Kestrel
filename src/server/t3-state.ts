import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export interface BulkThreadSnapshot {
  threadId: string;
  status: string;
  branch: string | null;
  pendingRequestCount: number;
  updatedAt: string | null;
  error: string | null;
}

export interface BulkThreadPollResult {
  source: "sqlite" | "missing" | "unavailable";
  threads: Map<string, BulkThreadSnapshot>;
  deletedThreadIds?: Set<string>;
}

const CREDIT_LIMIT_RE =
  /(?:out of|insufficient|no more|exhausted|ran out of) (?:[a-z]+ )?credits|credit (?:balance|limit)|usage limit|quota exceeded|insufficient_quota|credits? (?:exhausted|depleted)/i;
const RATE_LIMIT_RE = /rate.limit(?:ed| exceeded)|too many requests/i;
const ACTIVE_STATUSES = new Set(["running", "starting", "queued", "preparing"]);
const STOPPED_STATUSES = new Set(["interrupted", "cancelled", "canceled", "rolled_back"]);

export function normalizeT3Status(
  raw: string,
  pendingRequestCount = 0,
  errorText?: string | null,
): { status: string; reason: string | null } {
  const trimmed = raw.trim();
  const normalized = trimmed.toLowerCase();
  const ignoreError = ACTIVE_STATUSES.has(normalized) || normalized === "completed";
  const details = ignoreError ? "" : (errorText?.trim() ?? "");
  const reason = details ? details.slice(0, 350) : null;
  if (!ignoreError) {
    if (CREDIT_LIMIT_RE.test(details)) {
      return { status: "Out of credits", reason: reason ?? "T3 reported a usage or credit limit." };
    }
    if (RATE_LIMIT_RE.test(details)) {
      return { status: "Rate limited", reason };
    }
  }
  if (STOPPED_STATUSES.has(normalized)) return { status: "Stopped", reason };
  if (pendingRequestCount > 0 || normalized === "waiting") {
    return { status: "Waiting for input", reason };
  }
  if (normalized === "failed" || reason) {
    return { status: "Failed", reason };
  }
  return { status: trimmed || "unknown", reason: null };
}

type ProjectionTable =
  | "orchestration_v2_projection_threads"
  | "orchestration_v2_projection_provider_threads"
  | "orchestration_v2_projection_runs"
  | "orchestration_v2_projection_runtime_requests"
  | "orchestration_v2_projection_turn_items";

interface ExtractedFields {
  deleted: boolean;
  status: string | null;
  branch: string | null;
  pendingRequestCount: number | null;
  updatedAt: string | null;
  error: string | null;
  activeProviderThreadId: string | null;
}

interface RunSummary {
  runId: string | null;
  status: string | null;
  updatedAt: string | null;
  error: string | null;
}

function defaultT3UserdataDir(): string {
  return join(process.env.T3CODE_HOME || join(homedir(), ".t3"), "userdata");
}

function tableColumns(db: DatabaseSync, table: ProjectionTable): Set<string> {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name?: unknown }>;
  const columns = new Set<string>();
  for (const row of rows) {
    if (typeof row.name === "string") columns.add(row.name);
  }
  return columns;
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function nonNegativeInt(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) return Math.trunc(value);
  if (typeof value === "bigint" && value >= 0n) return Number(value);
  return null;
}

function parsePayload(raw: unknown): Record<string, unknown> {
  if (raw === null || raw === undefined || raw === "") return {};
  if (typeof raw !== "string") return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function extractError(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") return nonEmptyString(value);
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    const message = nonEmptyString(record.message);
    if (message) return message;
    if ("failure" in record) {
      const nested = extractError(record.failure);
      if (nested) return nested;
    }
    const serialized = JSON.stringify(value);
    return serialized && serialized !== "{}" ? serialized : null;
  }
  return nonEmptyString(String(value));
}

function extractPendingCount(
  row: Record<string, unknown>,
  payload: Record<string, unknown>,
): number | null {
  const direct = nonNegativeInt(row.pending_request_count);
  if (direct !== null) return direct;
  const fromPayload = nonNegativeInt(payload.pendingRequestCount ?? payload.pending_request_count);
  if (fromPayload !== null) return fromPayload;
  const approvals = nonNegativeInt(row.pending_approval_count);
  const inputs = nonNegativeInt(row.pending_user_input_count);
  if (approvals !== null || inputs !== null) return (approvals ?? 0) + (inputs ?? 0);
  return null;
}

function extractRowFields(row: Record<string, unknown>): ExtractedFields {
  const payload = parsePayload(row.payload_json);
  return {
    deleted: row.deleted_at != null || Boolean(payload.deletedAt) || Boolean(payload.deleted_at),
    status: nonEmptyString(row.status) ?? nonEmptyString(payload.status),
    branch: nonEmptyString(row.branch) ?? nonEmptyString(payload.branch),
    pendingRequestCount: extractPendingCount(row, payload),
    updatedAt:
      nonEmptyString(row.updated_at) ??
      nonEmptyString(payload.updatedAt) ??
      nonEmptyString(payload.updated_at),
    error:
      extractError(row.error) ??
      extractError(row.last_error) ??
      extractError(payload.error) ??
      extractError(payload.lastError) ??
      extractError(payload.last_error),
    activeProviderThreadId:
      nonEmptyString(row.active_provider_thread_id) ?? nonEmptyString(payload.activeProviderThreadId),
  };
}

function readLatestRuns(db: DatabaseSync, idsJson: string): Map<string, RunSummary> {
  const cols = tableColumns(db, "orchestration_v2_projection_runs");
  const result = new Map<string, RunSummary>();
  if (!cols.has("thread_id") || !cols.has("status")) return result;
  const selected = [
    "thread_id",
    "run_id",
    "status",
    "completed_at",
    "requested_at",
    "updated_at",
    "error",
    "last_error",
    "payload_json",
  ].filter((col) => cols.has(col));
  const orderBy = cols.has("ordinal")
    ? cols.has("run_id")
      ? "ordinal DESC, run_id DESC"
      : "ordinal DESC"
    : cols.has("completed_at") && cols.has("requested_at")
      ? "coalesce(completed_at, requested_at) DESC"
      : cols.has("updated_at")
        ? "updated_at DESC"
        : cols.has("run_id")
          ? "run_id DESC"
          : "1";
  const rows = db
    .prepare(
      `SELECT ${selected.join(", ")} FROM (
        SELECT ${selected.join(", ")},
          ROW_NUMBER() OVER (PARTITION BY thread_id ORDER BY ${orderBy}) AS _rn
        FROM orchestration_v2_projection_runs
        WHERE thread_id IN (SELECT value FROM json_each(?))
      ) WHERE _rn = 1`,
    )
    .all(idsJson) as Record<string, unknown>[];
  for (const row of rows) {
    const threadId = nonEmptyString(row.thread_id);
    if (!threadId) continue;
    const payload = parsePayload(row.payload_json);
    result.set(threadId, {
      runId: nonEmptyString(row.run_id) ?? nonEmptyString(payload.id),
      status: nonEmptyString(row.status) ?? nonEmptyString(payload.status),
      updatedAt:
        nonEmptyString(row.completed_at) ??
        nonEmptyString(row.updated_at) ??
        nonEmptyString(row.requested_at) ??
        nonEmptyString(payload.completedAt) ??
        nonEmptyString(payload.updatedAt),
      error:
        extractError(row.error) ??
        extractError(row.last_error) ??
        extractError(payload.error) ??
        extractError(payload.lastError) ??
        extractError(payload.last_error),
    });
  }
  return result;
}

function readProviderThreads(
  db: DatabaseSync,
  baseByThreadId: Map<string, ExtractedFields>,
  idsJson: string,
): Map<string, ExtractedFields> {
  const cols = tableColumns(db, "orchestration_v2_projection_provider_threads");
  const result = new Map<string, ExtractedFields>();
  if (cols.size === 0) return result;
  const selected = [
    "provider_thread_id",
    "thread_id",
    "status",
    "branch",
    "pending_request_count",
    "updated_at",
    "error",
    "last_error",
    "last_run_ordinal",
    "payload_json",
  ].filter((col) => cols.has(col));
  if (cols.has("thread_id")) {
    const orderTerms: string[] = [];
    if (cols.has("last_run_ordinal")) orderTerms.push("last_run_ordinal DESC");
    if (cols.has("updated_at")) orderTerms.push("updated_at DESC");
    const orderClause = orderTerms.length > 0 ? ` ORDER BY ${orderTerms.join(", ")}` : "";
    const rows = db
      .prepare(
        `SELECT ${selected.join(", ")} FROM orchestration_v2_projection_provider_threads WHERE thread_id IN (SELECT value FROM json_each(?))${orderClause}`,
      )
      .all(idsJson) as Record<string, unknown>[];
    const matchedActive = new Set<string>();
    for (const row of rows) {
      const threadId = nonEmptyString(row.thread_id);
      if (!threadId || matchedActive.has(threadId)) continue;
      const activeId = baseByThreadId.get(threadId)?.activeProviderThreadId;
      const providerThreadId = nonEmptyString(row.provider_thread_id);
      const isActiveMatch = Boolean(activeId && providerThreadId === activeId);
      if (isActiveMatch || !result.has(threadId)) {
        result.set(threadId, extractRowFields(row));
        if (isActiveMatch) matchedActive.add(threadId);
      }
    }
    return result;
  }
  if (!cols.has("provider_thread_id")) return result;
  const providerToThread = new Map<string, string>();
  for (const [threadId, fields] of baseByThreadId) {
    if (fields.activeProviderThreadId) {
      providerToThread.set(fields.activeProviderThreadId, threadId);
    }
  }
  if (providerToThread.size === 0) return result;
  const rows = db
    .prepare(
      `SELECT ${selected.join(", ")} FROM orchestration_v2_projection_provider_threads WHERE provider_thread_id IN (SELECT value FROM json_each(?))`,
    )
    .all(JSON.stringify([...providerToThread.keys()])) as Record<string, unknown>[];
  for (const row of rows) {
    const providerThreadId = nonEmptyString(row.provider_thread_id);
    if (!providerThreadId) continue;
    const threadId = providerToThread.get(providerThreadId);
    if (threadId) result.set(threadId, extractRowFields(row));
  }
  return result;
}

function readPendingRuntimeRequests(db: DatabaseSync, idsJson: string): Map<string, number> {
  const cols = tableColumns(db, "orchestration_v2_projection_runtime_requests");
  const result = new Map<string, number>();
  if (!cols.has("thread_id")) return result;
  const predicate =
    cols.has("resolved_at") && cols.has("status")
      ? "resolved_at IS NULL AND lower(coalesce(status, '')) NOT IN ('resolved', 'cancelled', 'canceled', 'expired', 'dismissed', 'completed')"
      : cols.has("resolved_at")
        ? "resolved_at IS NULL"
        : cols.has("status")
          ? "lower(coalesce(status, '')) IN ('pending', 'open', 'waiting')"
          : null;
  if (!predicate) return result;
  const rows = db
    .prepare(
      `SELECT thread_id, COUNT(*) AS pending_count
       FROM orchestration_v2_projection_runtime_requests
       WHERE thread_id IN (SELECT value FROM json_each(?)) AND ${predicate}
       GROUP BY thread_id`,
    )
    .all(idsJson) as Array<{ thread_id?: unknown; pending_count?: unknown }>;
  for (const row of rows) {
    const threadId = nonEmptyString(row.thread_id);
    const count = nonNegativeInt(row.pending_count);
    if (threadId && count !== null) result.set(threadId, count);
  }
  return result;
}

function readRunErrorItems(db: DatabaseSync, runIds: string[]): Map<string, string> {
  const result = new Map<string, string>();
  if (runIds.length === 0) return result;
  const cols = tableColumns(db, "orchestration_v2_projection_turn_items");
  if (!cols.has("run_id") || !cols.has("type") || !cols.has("payload_json")) return result;
  const orderBy = cols.has("ordinal")
    ? "ordinal DESC"
    : cols.has("updated_at")
      ? "updated_at DESC"
      : "1";
  const rows = db
    .prepare(
      `SELECT run_id, payload_json FROM (
        SELECT run_id, payload_json,
          ROW_NUMBER() OVER (PARTITION BY run_id ORDER BY ${orderBy}) AS _rn
        FROM orchestration_v2_projection_turn_items
        WHERE run_id IN (SELECT value FROM json_each(?)) AND type = 'error'
      ) WHERE _rn = 1`,
    )
    .all(JSON.stringify(runIds)) as Array<{ run_id?: unknown; payload_json?: unknown }>;
  for (const row of rows) {
    const runId = nonEmptyString(row.run_id);
    if (!runId) continue;
    const payload = parsePayload(row.payload_json);
    const message =
      extractError(payload.failure) ?? extractError(payload.error) ?? extractError(payload.message);
    if (message) result.set(runId, message);
  }
  return result;
}

function readFromDatabase(db: DatabaseSync, uniqueIds: string[]): BulkThreadPollResult {
  const threadCols = tableColumns(db, "orchestration_v2_projection_threads");
  if (!threadCols.has("thread_id")) {
    return { source: "unavailable", threads: new Map() };
  }
  const selected = [
    "thread_id",
    "deleted_at",
    "status",
    "branch",
    "pending_request_count",
    "pending_approval_count",
    "pending_user_input_count",
    "updated_at",
    "error",
    "last_error",
    "active_provider_thread_id",
    "payload_json",
  ].filter((col) => threadCols.has(col));
  const threadRows = db
    .prepare(
      `SELECT ${selected.join(", ")} FROM orchestration_v2_projection_threads WHERE thread_id IN (SELECT value FROM json_each(?))`,
    )
    .all(JSON.stringify(uniqueIds)) as Record<string, unknown>[];

  const baseByThreadId = new Map<string, ExtractedFields>();
  const deletedThreadIds = new Set<string>();
  for (const row of threadRows) {
    const threadId = nonEmptyString(row.thread_id);
    if (!threadId) continue;
    const fields = extractRowFields(row);
    if (fields.deleted) {
      deletedThreadIds.add(threadId);
    } else {
      baseByThreadId.set(threadId, fields);
    }
  }
  if (baseByThreadId.size === 0) {
    return { source: "sqlite", threads: new Map(), deletedThreadIds };
  }

  const matchedIdsJson = JSON.stringify([...baseByThreadId.keys()]);
  const runsByThread = readLatestRuns(db, matchedIdsJson);
  const providerByThread = readProviderThreads(db, baseByThreadId, matchedIdsJson);
  const pendingRequestsByThread = readPendingRuntimeRequests(db, matchedIdsJson);

  const errorRunIds: string[] = [];
  for (const [threadId, base] of baseByThreadId) {
    const run = runsByThread.get(threadId);
    const provider = providerByThread.get(threadId);
    const rawStatus = (base.status ?? run?.status ?? provider?.status ?? "").toLowerCase();
    const hasError = Boolean(base.error ?? run?.error ?? provider?.error);
    if (
      !hasError &&
      run?.runId &&
      rawStatus &&
      rawStatus !== "completed" &&
      !ACTIVE_STATUSES.has(rawStatus)
    ) {
      errorRunIds.push(run.runId);
    }
  }
  const runErrorByRunId = readRunErrorItems(db, errorRunIds);

  const threads = new Map<string, BulkThreadSnapshot>();
  for (const [threadId, base] of baseByThreadId) {
    const run = runsByThread.get(threadId);
    const provider = providerByThread.get(threadId);
    const rawStatus = base.status ?? run?.status ?? provider?.status ?? "unknown";
    const branch = base.branch ?? provider?.branch ?? null;
    const updatedAt = base.updatedAt ?? run?.updatedAt ?? provider?.updatedAt ?? null;
    const directPending = base.pendingRequestCount ?? provider?.pendingRequestCount ?? 0;
    const runtimePending = pendingRequestsByThread.get(threadId) ?? 0;
    const pendingRequestCount = Math.max(directPending, runtimePending);
    const rawError =
      base.error ??
      run?.error ??
      provider?.error ??
      (run?.runId ? (runErrorByRunId.get(run.runId) ?? null) : null);
    const normalized = normalizeT3Status(rawStatus, pendingRequestCount, rawError);
    threads.set(threadId, {
      threadId,
      status: normalized.status,
      branch,
      pendingRequestCount,
      updatedAt,
      error: normalized.reason,
    });
  }
  return { source: "sqlite", threads, deletedThreadIds };
}

export async function readT3ThreadStates(
  threadIds: readonly string[],
  t3UserdataDir = defaultT3UserdataDir(),
): Promise<BulkThreadPollResult> {
  if (threadIds.length === 0) {
    return { source: "sqlite", threads: new Map(), deletedThreadIds: new Set() };
  }
  const uniqueIds = [...new Set(threadIds)];
  const dbPath = join(t3UserdataDir, "statev2.sqlite");
  try {
    await stat(dbPath);
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      db.exec("PRAGMA busy_timeout=1500");
      return readFromDatabase(db, uniqueIds);
    } finally {
      db.close();
    }
  } catch (error) {
    const source = (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unavailable";
    return { source, threads: new Map() };
  }
}
