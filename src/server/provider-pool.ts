import type { UsageLimit } from "../shared/usage";

const LIMIT_COOLDOWN_PERCENT = 98;
const RATE_LIMIT_BASE_MS = 30_000;
const RATE_LIMIT_MAX_MS = 15 * 60_000;
const CREDITS_COOLDOWN_MS = 30 * 60_000;

export interface PoolProviderHealth {
  provider: string;
  activeRuns: number;
  cooldownUntil: string | null;
  usedPercent: number | null;
  resetsAt: string | null;
  status: "healthy" | "cooldown" | "exhausted";
}

export interface SelectionRequest {
  pool: readonly string[];
  preferred?: string | null;
  activeByProvider: ReadonlyMap<string, number>;
  perProviderLimit?: number;
  now?: number;
}

export interface SelectionResult {
  selection: string | null;
  provider: string | null;
  model: string | null;
  waitUntil: string | null;
  reason: string | null;
}

type CooldownKind = "rate_limit" | "credits";

interface ProviderState {
  cooldownUntilMs: number | null;
  cooldownKind: CooldownKind | null;
  strikes: number;
  windows: Map<string, UsageLimit>;
}

interface ParsedCandidate {
  selection: string;
  provider: string;
  model: string;
}

export function splitModelSelection(selection: string): { provider: string; model: string } {
  const trimmed = selection.trim();
  const slash = trimmed.indexOf("/");
  if (slash === -1) return { provider: trimmed, model: "" };
  return {
    provider: trimmed.slice(0, slash).trim(),
    model: trimmed.slice(slash + 1).trim(),
  };
}

function parseCandidate(selection: string | null | undefined): ParsedCandidate | null {
  if (!selection) return null;
  const { provider, model } = splitModelSelection(selection);
  if (!provider || !model) return null;
  return { selection: `${provider}/${model}`, provider, model };
}

function parseTimestamp(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : null;
}

function parseFutureTimestamp(iso: string | null | undefined, now: number): number | null {
  const parsed = parseTimestamp(iso);
  return parsed !== null && parsed > now ? parsed : null;
}

function providerFamily(provider: string): string {
  const base = provider
    .trim()
    .toLowerCase()
    .replace(/[_-]\d+$/, "");
  if (base === "claudeagent" || base === "claude") return "claude";
  return base;
}

function isHigherPriorityLimit(candidate: UsageLimit, current: UsageLimit, now: number): boolean {
  const candidateReset = parseTimestamp(candidate.resetsAt) ?? Number.NEGATIVE_INFINITY;
  const currentReset = parseTimestamp(current.resetsAt) ?? Number.NEGATIVE_INFINITY;
  const candidateActive = candidateReset > now;
  const currentActive = currentReset > now;
  if (candidateActive !== currentActive) return candidateActive;

  const candidateObserved = parseTimestamp(candidate.observedAt) ?? Number.NEGATIVE_INFINITY;
  const currentObserved = parseTimestamp(current.observedAt) ?? Number.NEGATIVE_INFINITY;
  if (candidateActive) {
    if (candidate.usedPercent !== current.usedPercent) {
      return candidate.usedPercent > current.usedPercent;
    }
    if (candidateReset !== currentReset) return candidateReset > currentReset;
    return candidateObserved >= currentObserved;
  }

  if (candidateObserved !== currentObserved) return candidateObserved > currentObserved;
  return candidate.usedPercent >= current.usedPercent;
}

function summarizeLimits(
  windows: ReadonlyMap<string, UsageLimit>,
  now: number,
): { usedPercent: number | null; resetsAt: string | null } {
  let chosen: UsageLimit | null = null;
  for (const limit of windows.values()) {
    if (!chosen || isHigherPriorityLimit(limit, chosen, now)) {
      chosen = limit;
    }
  }
  return chosen
    ? { usedPercent: chosen.usedPercent, resetsAt: chosen.resetsAt }
    : { usedPercent: null, resetsAt: null };
}

export class ProviderPool {
  private readonly providers = new Map<string, ProviderState>();

  private stateFor(provider: string): ProviderState {
    let state = this.providers.get(provider);
    if (!state) {
      state = {
        cooldownUntilMs: null,
        cooldownKind: null,
        strikes: 0,
        windows: new Map(),
      };
      this.providers.set(provider, state);
    }
    return state;
  }

  private activeCooldownMs(state: ProviderState | undefined, now: number): number | null {
    if (!state || state.cooldownUntilMs === null || state.cooldownUntilMs <= now) return null;
    return state.cooldownUntilMs;
  }

  ingestLimits(limits: readonly UsageLimit[], now = Date.now()): void {
    for (const limit of limits) {
      const id = limit.provider.trim();
      if (!id) continue;
      const state = this.stateFor(id);
      const windowKey = `${limit.pool}:${limit.minutes}`;
      const previous = state.windows.get(windowKey);
      const incomingObserved = parseTimestamp(limit.observedAt);
      const previousObserved = previous ? parseTimestamp(previous.observedAt) : null;
      if (
        previous &&
        incomingObserved !== null &&
        previousObserved !== null &&
        incomingObserved < previousObserved
      ) {
        continue;
      }
      state.windows.set(windowKey, limit);

      if (limit.usedPercent < LIMIT_COOLDOWN_PERCENT) continue;
      const resetMs = parseFutureTimestamp(limit.resetsAt, now);
      if (resetMs === null) continue;

      const currentMs = this.activeCooldownMs(state, now);
      if (currentMs === null || resetMs > currentMs) {
        if (!(state.cooldownKind === "credits" && currentMs !== null)) {
          state.cooldownKind = "rate_limit";
        }
        state.cooldownUntilMs = resetMs;
      }
    }
  }

  markRateLimited(provider: string, resetIso?: string | null, now = Date.now()): void {
    const id = provider.trim();
    if (!id) return;
    const state = this.stateFor(id);
    state.strikes += 1;
    const explicitReset = parseFutureTimestamp(resetIso, now);
    const backoffMs = Math.min(
      RATE_LIMIT_MAX_MS,
      RATE_LIMIT_BASE_MS * 2 ** Math.min(state.strikes - 1, 10),
    );
    const targetMs = explicitReset ?? now + backoffMs;
    const currentMs = this.activeCooldownMs(state, now);
    if (state.cooldownKind === "credits" && currentMs !== null && currentMs >= targetMs) {
      return;
    }
    state.cooldownKind = "rate_limit";
    state.cooldownUntilMs = explicitReset !== null ? explicitReset : Math.max(currentMs ?? 0, targetMs);
  }

  markOutOfCredits(provider: string, resetIso?: string | null, now = Date.now()): void {
    const id = provider.trim();
    if (!id) return;
    const state = this.stateFor(id);
    const explicitReset = parseFutureTimestamp(resetIso, now);
    const currentMs = this.activeCooldownMs(state, now);
    state.cooldownKind = "credits";
    state.cooldownUntilMs =
      explicitReset !== null ? explicitReset : Math.max(currentMs ?? 0, now + CREDITS_COOLDOWN_MS);
  }

  markSuccess(provider: string, now = Date.now()): void {
    const id = provider.trim();
    const state = this.providers.get(id);
    if (!state) return;
    state.strikes = 0;
    if (state.cooldownUntilMs !== null && state.cooldownUntilMs <= now) {
      state.cooldownUntilMs = null;
      state.cooldownKind = null;
    }
  }

  isAvailable(provider: string, now = Date.now()): boolean {
    const state = this.providers.get(provider.trim());
    return this.activeCooldownMs(state, now) === null;
  }

  select(req: SelectionRequest): SelectionResult {
    const now = req.now ?? Date.now();
    const candidates: ParsedCandidate[] = [];
    const seen = new Set<string>();

    const addCandidate = (raw: string | null | undefined) => {
      const parsed = parseCandidate(raw);
      if (!parsed || seen.has(parsed.selection)) return;
      seen.add(parsed.selection);
      candidates.push(parsed);
    };

    addCandidate(req.preferred);
    for (const entry of req.pool) addCandidate(entry);

    if (!candidates.length) {
      return {
        selection: null,
        provider: null,
        model: null,
        waitUntil: null,
        reason: "No valid models configured in provider pool.",
      };
    }

    const limit =
      req.perProviderLimit !== undefined && Number.isFinite(req.perProviderLimit)
        ? req.perProviderLimit
        : Number.POSITIVE_INFINITY;

    let earliestCooldownMs: number | null = null;
    let sawCooldown = false;
    let sawCredits = false;
    let sawRateLimit = false;
    let sawCapped = false;

    for (const candidate of candidates) {
      const state = this.providers.get(candidate.provider);
      const cooldownMs = this.activeCooldownMs(state, now);
      if (cooldownMs !== null) {
        sawCooldown = true;
        if (state?.cooldownKind === "credits") sawCredits = true;
        else sawRateLimit = true;
        if (earliestCooldownMs === null || cooldownMs < earliestCooldownMs) {
          earliestCooldownMs = cooldownMs;
        }
        continue;
      }

      const active = req.activeByProvider.get(candidate.provider) ?? 0;
      if (active >= limit) {
        sawCapped = true;
        continue;
      }

      return {
        selection: candidate.selection,
        provider: candidate.provider,
        model: candidate.model,
        waitUntil: null,
        reason: null,
      };
    }

    const waitUntil = earliestCooldownMs !== null ? new Date(earliestCooldownMs).toISOString() : null;
    let reason: string;
    if (sawCooldown && sawCapped) {
      reason = "All candidate providers are in cooldown or at their concurrency limit.";
    } else if (sawCapped) {
      reason = "All candidate providers are at their concurrency limit.";
    } else if (sawCredits && !sawRateLimit) {
      reason = "All candidate providers are out of credits.";
    } else {
      reason = "All candidate providers are in cooldown.";
    }

    return {
      selection: null,
      provider: null,
      model: null,
      waitUntil,
      reason,
    };
  }

  health(
    pool: readonly string[],
    activeByProvider: ReadonlyMap<string, number>,
    now = Date.now(),
  ): PoolProviderHealth[] {
    const providerOrder: string[] = [];
    const seen = new Set<string>();

    const record = (provider: string) => {
      const id = provider.trim();
      if (!id || seen.has(id)) return;
      seen.add(id);
      providerOrder.push(id);
    };

    for (const entry of pool) {
      const parsed = parseCandidate(entry);
      if (parsed) record(parsed.provider);
    }
    for (const provider of activeByProvider.keys()) {
      record(provider);
    }

    return providerOrder.map((provider) => {
      const state = this.providers.get(provider);
      const activeCooldown = this.activeCooldownMs(state, now);
      const limits = state ? summarizeLimits(state.windows, now) : { usedPercent: null, resetsAt: null };
      const status =
        activeCooldown === null
          ? "healthy"
          : state?.cooldownKind === "credits"
            ? "exhausted"
            : "cooldown";

      return {
        provider,
        activeRuns: activeByProvider.get(provider) ?? 0,
        cooldownUntil: activeCooldown !== null ? new Date(activeCooldown).toISOString() : null,
        usedPercent: limits.usedPercent,
        resetsAt: limits.resetsAt,
        status,
      };
    });
  }

  selectReviewModel(
    implementSelection: string,
    reviewModel: string | null,
    pool: readonly string[],
    now = Date.now(),
  ): string | null {
    const explicit = parseCandidate(reviewModel);
    if (explicit && this.isAvailable(explicit.provider, now)) {
      return explicit.selection;
    }

    const implementProvider = splitModelSelection(implementSelection).provider;
    const implementFamily = implementProvider ? providerFamily(implementProvider) : null;

    for (const entry of pool) {
      const candidate = parseCandidate(entry);
      if (!candidate) continue;
      if (!this.isAvailable(candidate.provider, now)) continue;
      if (implementFamily !== null && providerFamily(candidate.provider) === implementFamily) {
        continue;
      }
      return candidate.selection;
    }

    return null;
  }
}
