import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import type { Project } from "../shared/model";
import type { UsageRecord, UsageReport } from "../shared/usage";
import { type CodexSession, codexLimits } from "./limits";

const count = z.int().nonnegative();
const identifier = z.string().trim().min(1).max(160);
const turn = z.object({
  inputTokens: count,
  outputTokens: count,
  cachedInputTokens: count.default(0),
  cacheCreationTokens: count.default(0),
  reasoningTokens: count.default(0),
  usageStatus: z.enum(["complete", "partial"]),
  models: z.array(identifier).optional(),
  costUsd: z.number().nonnegative().nullish(),
  localCommand: z.boolean().optional(),
});
const rate = z.number().nonnegative().optional();
const prices = z.object({
  input_cost_per_token: rate,
  cache_read_input_token_cost: rate,
  cache_creation_input_token_cost: rate,
  output_cost_per_token: rate,
});
type Rates = z.infer<typeof prices>;
type PriceList = { at: string | null; models: Map<string, Rates> };

// Use the same locally cached base USD rates as T3. A turn can contain
// many requests, so treating its whole input as one long prompt is wrong.
async function readPrices(path: string, models: Set<string>): Promise<PriceList> {
  const { size } = await stat(path);
  if (size > 32 * 1024 * 1024) throw new Error("Pricing file too large");
  const { document, fetchedAtMs } = JSON.parse(await readFile(path, "utf8"));
  const known = new Map<string, Rates>();
  for (const model of models) {
    if (!Object.hasOwn(document, model)) continue;
    const result = prices.safeParse(document[model]);
    if (result.success) known.set(model, result.data);
  }
  const date = new Date(fetchedAtMs);
  return {
    at: Number.isSafeInteger(fetchedAtMs) && Number.isFinite(date.getTime()) ? date.toISOString() : null,
    models: known,
  };
}

function estimate(record: UsageRecord, rates?: Rates) {
  if (!rates) return null;
  const components = [
    [record.input, rates.input_cost_per_token],
    [record.cacheRead, rates.cache_read_input_token_cost],
    [record.cacheWrite, rates.cache_creation_input_token_cost],
    [record.output, rates.output_cost_per_token],
  ];
  let cost = 0;
  for (const [tokens, price] of components) {
    if (!tokens) continue;
    if (price === undefined) return null;
    cost += tokens * price;
  }
  return Number.isFinite(cost) ? Number(cost.toPrecision(12)) : null;
}

export interface UsageLink {
  thread: string;
  project: string;
  issue: string;
}

const defaults = () => ({
  t3: join(process.env.T3CODE_HOME || join(homedir(), ".t3"), "userdata"),
  codex: process.env.CODEX_HOME || join(homedir(), ".codex"),
});

export async function readUsage(
  projects: Pick<Project, "key" | "path">[],
  links: UsageLink[],
  days: number,
  homes = defaults(),
  now = new Date(),
): Promise<UsageReport> {
  const report: UsageReport = {
    status: "ready",
    checkedAt: now.toISOString(),
    ratesAt: null,
    records: [],
    limits: [],
    skipped: 0,
  };
  const roots = new Map(projects.filter((p) => p.path).map((p) => [p.path, p.key]));
  const linked = new Map(links.map((l) => [l.thread, l]));
  if (!roots.size && !linked.size) return report;
  const since = new Date(now);
  since.setHours(0, 0, 0, 0);
  since.setDate(since.getDate() - days + 1);
  const sessions: CodexSession[] = [];
  const path = join(homes.t3, "statev2.sqlite");
  try {
    await stat(path);
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      // turnTokenUsage is per turn. tokenUsage is the current context size,
      // which must never be added to the spend or historical token count.
      const rows = db
        .prepare(`
        SELECT t.thread_id, p.workspace_root, v.driver, v.provider_instance_id,
          json_extract(v.payload_json,'$.nativeThreadRef.nativeId') AS native_id,
          coalesce(u.completed_at,u.started_at) AS at,
          json_extract(u.payload_json,'$.model') AS model,
          json_extract(u.payload_json,'$.turnTokenUsage') AS usage
        FROM orchestration_v2_projection_provider_turns u
        JOIN orchestration_v2_projection_provider_threads v ON v.provider_thread_id=u.provider_thread_id
        JOIN orchestration_v2_projection_threads t ON t.thread_id=u.thread_id
        LEFT JOIN projection_projects p ON p.project_id=t.project_id
        WHERE t.deleted_at IS NULL AND p.deleted_at IS NULL
          AND (p.workspace_root IN (SELECT value FROM json_each(?))
            OR t.thread_id IN (SELECT value FROM json_each(?)))
          AND coalesce(u.completed_at,u.started_at)>=?
        ORDER BY at DESC`)
        .iterate(
          JSON.stringify([...roots.keys()]),
          JSON.stringify([...linked.keys()]),
          since.toISOString(),
        );
      for (const row of rows) {
        const link = linked.get(String(row.thread_id));
        const project = link?.project ?? roots.get(String(row.workspace_root));
        const at = Date.parse(String(row.at));
        if (!project || !Number.isFinite(at) || at > now.getTime()) continue;
        const provider = identifier.safeParse(row.provider_instance_id || row.driver).data ?? "Unknown";
        if (row.driver === "codex" && typeof row.native_id === "string")
          sessions.push({ id: row.native_id, provider });
        if (!row.usage) continue;
        const parsed = turn.safeParse(JSON.parse(String(row.usage)));
        if (!parsed.success) {
          report.skipped++;
          continue;
        }
        const usage = parsed.data;
        if (usage.localCommand) continue;
        const input = usage.inputTokens - usage.cachedInputTokens - usage.cacheCreationTokens;
        if (input < 0 || usage.reasoningTokens > usage.outputTokens) {
          report.skipped++;
          continue;
        }
        const model = usage.models?.length
          ? usage.models.length === 1
            ? usage.models[0]
            : "Multiple models"
          : (identifier.safeParse(row.model).data ?? "Unknown");
        report.records.push({
          project,
          issue: link?.issue ?? null,
          provider,
          model,
          at: new Date(at).toISOString(),
          input,
          cacheRead: usage.cachedInputTokens,
          cacheWrite: usage.cacheCreationTokens,
          output: usage.outputTokens,
          reasoning: usage.reasoningTokens,
          costUsd: usage.costUsd ?? null,
          partial: usage.usageStatus === "partial",
        });
      }
    } finally {
      db.close();
    }
  } catch (error) {
    report.status = (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unavailable";
    report.records = [];
    return report;
  }
  const [rates, limits] = await Promise.all([
    readPrices(
      join(homes.t3, "usage-model-rates.json"),
      new Set(report.records.map((r) => r.model)),
    ).catch(() => null),
    codexLimits(homes.codex, sessions, now.getTime()).catch(() => []),
  ]);
  report.limits = limits;
  if (rates) {
    report.ratesAt = rates.at;
    for (const record of report.records) {
      record.costUsd ??= estimate(record, rates.models.get(record.model));
    }
  }
  return report;
}
