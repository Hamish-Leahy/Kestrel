import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import type { UsageLimit } from "../shared/usage";

const window = z.object({
  used_percent: z.number().min(0).max(100),
  window_minutes: z.int().positive(),
  resets_at: z.int().positive().max(253402300799),
});
const sample = z.object({
  timestamp: z.iso.datetime({ offset: true }),
  type: z.literal("event_msg"),
  payload: z.object({
    type: z.literal("token_count"),
    rate_limits: z.object({
      limit_id: z
        .string()
        .regex(/^[\w.-]{1,60}$/)
        .nullish(),
      primary: window.nullish(),
      secondary: window.nullish(),
    }),
  }),
});

export interface CodexSession {
  provider: string;
  id: string;
}

// The Codex index is external data. Only allow the expected session file for
// this particular native thread. Never return, retain or log transcript text.
async function readLimits(home: string, path: string, session: CodexSession, now: number) {
  const file = await realpath(path);
  const local = relative(home, file);
  if (
    !/^(sessions\/\d{4}\/\d{2}\/\d{2}|archived_sessions)\/rollout-[\dT:-]+-[a-f0-9-]+\.jsonl$/.test(
      local,
    ) ||
    !file.endsWith(`-${session.id}.jsonl`)
  )
    return [];
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile()) return [];
    const { size } = info;
    const tail = Buffer.alloc(Math.min(size, 256 * 1024));
    await handle.read(tail, 0, tail.length, size - tail.length);
    const results: UsageLimit[] = [];
    for (const line of tail.toString().split("\n")) {
      if (!line.startsWith("{") || !line.includes('"rate_limits"') || !line.includes('"token_count"'))
        continue;
      try {
        const parsed = sample.safeParse(JSON.parse(line));
        if (!parsed.success) continue;
        const { timestamp, payload } = parsed.data;
        const rates = payload.rate_limits;
        const time = Date.parse(timestamp);
        if (time > now) continue;
        for (const limit of [rates.primary, rates.secondary]) {
          if (!limit || limit.resets_at * 1000 <= now) continue;
          results.push({
            provider: session.provider,
            pool: rates.limit_id ?? "codex",
            minutes: limit.window_minutes,
            usedPercent: limit.used_percent,
            resetsAt: new Date(limit.resets_at * 1000).toISOString(),
            observedAt: new Date(time).toISOString(),
          });
        }
      } catch {
        // A concurrently appended line can be incomplete.
      }
    }
    return results;
  } finally {
    await handle.close();
  }
}

// Sample recent sessions per instance, since multiple Codex accounts can
// have independent rolling windows. A rate sample is never a usage charge.
export async function codexLimits(home: string, sessions: CodexSession[], now: number) {
  if (!sessions.length) return [];
  const root = await realpath(home);
  const index = new DatabaseSync(join(root, "state_5.sqlite"), { readOnly: true });
  const files = [];
  try {
    const lookup = index.prepare("SELECT rollout_path FROM threads WHERE id=?");
    const seen = new Set<string>();
    const counts = new Map<string, number>();
    for (const session of sessions) {
      if (files.length >= 12) break;
      if (!/^[a-f0-9-]{36}$/.test(session.id) || seen.has(session.id)) continue;
      seen.add(session.id);
      const count = counts.get(session.provider) ?? 0;
      if (count >= 3) continue;
      const path = lookup.get(session.id)?.rollout_path;
      if (typeof path !== "string") continue;
      counts.set(session.provider, count + 1);
      files.push({ path, session });
    }
  } finally {
    index.close();
  }
  const windows = new Map<string, UsageLimit>();
  for (const { path, session } of files) {
    const limits = await readLimits(root, path, session, now).catch(() => []);
    for (const limit of limits) {
      const key = JSON.stringify([limit.provider, limit.pool, limit.minutes]);
      const previous = windows.get(key);
      if (!previous || previous.observedAt <= limit.observedAt) windows.set(key, limit);
    }
  }
  return [...windows.values()].sort(
    (a, b) =>
      a.provider.localeCompare(b.provider) || a.pool.localeCompare(b.pool) || a.minutes - b.minutes,
  );
}
