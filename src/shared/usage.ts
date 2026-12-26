export interface UsageRecord {
  at: string;
  project: string;
  issue: string | null;
  provider: string;
  model: string;
  // Disjoint categories. Reasoning is a subset of output.
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  reasoning: number;
  costUsd: number | null;
  partial: boolean;
}

export interface UsageLimit {
  provider: string;
  pool: string;
  minutes: number;
  usedPercent: number;
  resetsAt: string;
  observedAt: string;
}

export interface UsageReport {
  status: "ready" | "missing" | "unavailable";
  checkedAt: string;
  ratesAt: string | null;
  records: UsageRecord[];
  limits: UsageLimit[];
  skipped: number;
}

export function summarize(records: UsageRecord[]) {
  let input = 0,
    cacheRead = 0,
    cacheWrite = 0,
    output = 0,
    reasoning = 0;
  let priced = 0,
    cost = 0,
    partial = 0;
  for (const record of records) {
    input += record.input;
    cacheRead += record.cacheRead;
    cacheWrite += record.cacheWrite;
    output += record.output;
    reasoning += record.reasoning;
    if (record.partial) partial++;
    if (record.costUsd !== null) {
      priced++;
      cost += record.costUsd;
    }
  }
  return {
    input,
    cacheRead,
    cacheWrite,
    output,
    reasoning,
    total: input + cacheRead + cacheWrite + output,
    costUsd: priced ? Number(cost.toPrecision(12)) : null,
    turns: records.length,
    priced,
    partial,
  };
}
export type UsageTotals = ReturnType<typeof summarize>;

export function breakdown(records: UsageRecord[], by: (record: UsageRecord) => string) {
  const groups = new Map<string, UsageRecord[]>();
  for (const record of records) {
    const key = by(record);
    const group = groups.get(key);
    if (group) group.push(record);
    else groups.set(key, [record]);
  }
  return Array.from(groups, ([key, rows]) => ({ key, ...summarize(rows) })).sort(
    (a, b) => b.total - a.total || a.key.localeCompare(b.key),
  );
}
