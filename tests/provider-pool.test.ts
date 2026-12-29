import assert from "node:assert/strict";
import { test } from "node:test";
import { ProviderPool, splitModelSelection } from "../src/server/provider-pool";
import type { UsageLimit } from "../src/shared/usage";

const T0 = Date.parse("2026-06-01T12:00:00.000Z");
const iso = (offsetMs: number) => new Date(T0 + offsetMs).toISOString();

const defaultPool = [
  "codex/gpt-6.3-astra",
  "codex_2/gpt-6.3-astra",
  "claudeAgent/claude-opus-5-6",
  "antigravity/gemini-4-neon",
] as const;

test("splitModelSelection splits on the first slash and trims whitespace", () => {
  assert.deepEqual(splitModelSelection("codex/gpt-6.3-astra"), {
    provider: "codex",
    model: "gpt-6.3-astra",
  });
  assert.deepEqual(splitModelSelection("opencode/openai/gpt-6"), {
    provider: "opencode",
    model: "openai/gpt-6",
  });
  assert.deepEqual(splitModelSelection("  claudeAgent/claude-opus-5-6  "), {
    provider: "claudeAgent",
    model: "claude-opus-5-6",
  });
  assert.deepEqual(splitModelSelection("codex"), {
    provider: "codex",
    model: "",
  });
});

test("select picks primary provider in strict pool order while healthy and under limit", () => {
  const pool = new ProviderPool();
  const active = new Map([
    ["codex", 1],
    ["codex_2", 0],
    ["claudeAgent", 0],
  ]);

  const underLimit = pool.select({
    pool: defaultPool,
    activeByProvider: active,
    perProviderLimit: 2,
    now: T0,
  });
  assert.deepEqual(underLimit, {
    selection: "codex/gpt-6.3-astra",
    provider: "codex",
    model: "gpt-6.3-astra",
    waitUntil: null,
    reason: null,
  });

  active.set("codex", 2);
  const capped = pool.select({
    pool: defaultPool,
    activeByProvider: active,
    perProviderLimit: 2,
    now: T0,
  });
  assert.deepEqual(capped, {
    selection: "codex_2/gpt-6.3-astra",
    provider: "codex_2",
    model: "gpt-6.3-astra",
    waitUntil: null,
    reason: null,
  });
});

test("select respects preferred override unless in cooldown or capped, then fails over", () => {
  const pool = new ProviderPool();
  const active = new Map<string, number>();

  const preferredHealthy = pool.select({
    pool: defaultPool,
    preferred: "cursor/composer-2.5",
    activeByProvider: active,
    perProviderLimit: 1,
    now: T0,
  });
  assert.deepEqual(preferredHealthy, {
    selection: "cursor/composer-2.5",
    provider: "cursor",
    model: "composer-2.5",
    waitUntil: null,
    reason: null,
  });

  pool.markRateLimited("cursor", null, T0);
  const preferredInCooldown = pool.select({
    pool: defaultPool,
    preferred: "cursor/composer-2.5",
    activeByProvider: active,
    perProviderLimit: 1,
    now: T0,
  });
  assert.deepEqual(preferredInCooldown, {
    selection: "codex/gpt-6.3-astra",
    provider: "codex",
    model: "gpt-6.3-astra",
    waitUntil: null,
    reason: null,
  });

  const invalidPreferred = pool.select({
    pool: defaultPool,
    preferred: "not-a-valid-selection",
    activeByProvider: active,
    now: T0,
  });
  assert.equal(invalidPreferred.selection, "codex/gpt-6.3-astra");
});

test("markRateLimited applies exponential backoff, caps at 15 minutes, resets on markSuccess, and honors explicit resetsAt", () => {
  const pool = new ProviderPool();
  const expectedOffsets = [30_000, 60_000, 120_000, 240_000, 480_000, 900_000, 900_000];

  for (const expectedMs of expectedOffsets) {
    pool.markRateLimited("codex", null, T0);
    assert.equal(pool.isAvailable("codex", T0), false);
    assert.equal(pool.isAvailable("codex", T0 + expectedMs - 1), false);
    assert.equal(pool.isAvailable("codex", T0 + expectedMs), true);
    const [entry] = pool.health(["codex/gpt-6.3-astra"], new Map(), T0);
    assert.equal(entry.status, "cooldown");
    assert.equal(entry.cooldownUntil, iso(expectedMs));
  }

  pool.markSuccess("codex", T0 + 10_000);
  assert.equal(pool.isAvailable("codex", T0 + 10_000), false);

  const afterRecovery = T0 + 900_000;
  pool.markSuccess("codex", afterRecovery);
  assert.equal(pool.isAvailable("codex", afterRecovery), true);

  pool.markRateLimited("codex", null, afterRecovery);
  const [resetBackoff] = pool.health(["codex/gpt-6.3-astra"], new Map(), afterRecovery);
  assert.equal(resetBackoff.cooldownUntil, new Date(afterRecovery + 30_000).toISOString());

  const explicitReset = iso(7 * 60_000);
  pool.markRateLimited("claudeAgent", explicitReset, T0);
  const [explicitEntry] = pool.health(["claudeAgent/claude-opus-5-6"], new Map(), T0);
  assert.equal(explicitEntry.cooldownUntil, explicitReset);
  assert.equal(pool.isAvailable("claudeAgent", T0 + 7 * 60_000), true);

  pool.markRateLimited("antigravity", iso(-5_000), T0);
  const [pastResetEntry] = pool.health(["antigravity/gemini-4-neon"], new Map(), T0);
  assert.equal(pastResetEntry.cooldownUntil, iso(30_000));

  const livePool = new ProviderPool();
  const liveNow = Date.now();
  livePool.markRateLimited("codex", null, liveNow - 60_000);
  livePool.markSuccess("codex");
  livePool.markRateLimited("codex", null, liveNow);
  const [liveEntry] = livePool.health(["codex/gpt-6.3-astra"], new Map(), liveNow);
  assert.equal(liveEntry.cooldownUntil, new Date(liveNow + 30_000).toISOString());
});

test("ingestLimits records usage windows, ignores stale samples, and cools down providers at or above 98% until resetsAt", () => {
  const pool = new ProviderPool();
  const limits: UsageLimit[] = [
    {
      provider: "codex",
      pool: "codex",
      minutes: 300,
      usedPercent: 45,
      resetsAt: iso(2 * 3600_000),
      observedAt: iso(-60_000),
    },
    {
      provider: "codex",
      pool: "codex",
      minutes: 10080,
      usedPercent: 98,
      resetsAt: iso(24 * 3600_000),
      observedAt: iso(-60_000),
    },
    {
      provider: "codex_2",
      pool: "codex",
      minutes: 300,
      usedPercent: 97.9,
      resetsAt: iso(3600_000),
      observedAt: iso(-30_000),
    },
    {
      provider: "claudeAgent",
      pool: "claude",
      minutes: 300,
      usedPercent: 100,
      resetsAt: iso(-1_000),
      observedAt: iso(-60_000),
    },
  ];

  pool.ingestLimits(limits, T0);

  pool.ingestLimits(
    [
      {
        provider: "codex_2",
        pool: "codex",
        minutes: 300,
        usedPercent: 100,
        resetsAt: iso(3600_000),
        observedAt: iso(-120_000),
      },
    ],
    T0,
  );

  assert.equal(pool.isAvailable("codex", T0), false);
  assert.equal(pool.isAvailable("codex", T0 + 24 * 3600_000), true);
  assert.equal(pool.isAvailable("codex_2", T0), true);
  assert.equal(pool.isAvailable("claudeAgent", T0), true);

  const selected = pool.select({
    pool: defaultPool,
    activeByProvider: new Map(),
    now: T0,
  });
  assert.equal(selected.selection, "codex_2/gpt-6.3-astra");

  const report = pool.health(
    ["codex/gpt-6.3-astra", "codex_2/gpt-6.3-astra", "claudeAgent/claude-opus-5-6"],
    new Map([
      ["codex_2", 1],
      ["cursor", 2],
    ]),
    T0,
  );
  assert.deepEqual(report, [
    {
      provider: "codex",
      activeRuns: 0,
      cooldownUntil: iso(24 * 3600_000),
      usedPercent: 98,
      resetsAt: iso(24 * 3600_000),
      status: "cooldown",
    },
    {
      provider: "codex_2",
      activeRuns: 1,
      cooldownUntil: null,
      usedPercent: 97.9,
      resetsAt: iso(3600_000),
      status: "healthy",
    },
    {
      provider: "claudeAgent",
      activeRuns: 0,
      cooldownUntil: null,
      usedPercent: 100,
      resetsAt: iso(-1_000),
      status: "healthy",
    },
    {
      provider: "cursor",
      activeRuns: 2,
      cooldownUntil: null,
      usedPercent: null,
      resetsAt: null,
      status: "healthy",
    },
  ]);
});

test("select returns null with earliest waitUntil when all providers are unavailable", () => {
  const pool = new ProviderPool();
  pool.markRateLimited("codex", iso(120_000), T0);
  pool.markOutOfCredits("codex_2", null, T0);
  pool.markRateLimited("claudeAgent", iso(45_000), T0);
  pool.markOutOfCredits("antigravity", iso(600_000), T0);

  const result = pool.select({
    pool: defaultPool,
    activeByProvider: new Map(),
    now: T0,
  });
  assert.equal(result.selection, null);
  assert.equal(result.provider, null);
  assert.equal(result.model, null);
  assert.equal(result.waitUntil, iso(45_000));
  assert.ok(result.reason);

  const health = pool.health(defaultPool, new Map(), T0);
  const byProvider = new Map(health.map((entry) => [entry.provider, entry]));
  assert.equal(byProvider.get("codex_2")?.status, "exhausted");
  assert.equal(byProvider.get("codex_2")?.cooldownUntil, iso(30 * 60_000));
  assert.equal(byProvider.get("antigravity")?.status, "exhausted");
  assert.equal(byProvider.get("antigravity")?.cooldownUntil, iso(600_000));

  const cappedOnly = new ProviderPool().select({
    pool: ["codex/gpt-6.3-astra"],
    activeByProvider: new Map([["codex", 2]]),
    perProviderLimit: 2,
    now: T0,
  });
  assert.equal(cappedOnly.selection, null);
  assert.equal(cappedOnly.waitUntil, null);
  assert.ok(cappedOnly.reason);

  const emptyPool = new ProviderPool().select({
    pool: [],
    activeByProvider: new Map(),
    now: T0,
  });
  assert.equal(emptyPool.selection, null);
  assert.equal(emptyPool.waitUntil, null);
  assert.ok(emptyPool.reason);
});

test("selectReviewModel honors explicit reviewModel when available and otherwise picks a second provider family", () => {
  const pool = new ProviderPool();

  assert.equal(
    pool.selectReviewModel("codex/gpt-6.3-astra", "antigravity/gemini-4-neon", defaultPool, T0),
    "antigravity/gemini-4-neon",
  );

  assert.equal(
    pool.selectReviewModel("codex/gpt-6.3-astra", null, defaultPool, T0),
    "claudeAgent/claude-opus-5-6",
  );

  pool.markRateLimited("antigravity", null, T0);
  assert.equal(
    pool.selectReviewModel("codex/gpt-6.3-astra", "antigravity/gemini-4-neon", defaultPool, T0),
    "claudeAgent/claude-opus-5-6",
  );

  pool.markRateLimited("claudeAgent", null, T0);
  assert.equal(pool.selectReviewModel("codex/gpt-6.3-astra", null, defaultPool, T0), null);

  const freshPool = new ProviderPool();
  assert.equal(
    freshPool.selectReviewModel(
      "claudeAgent/claude-opus-5-6",
      null,
      ["claude/claude-sonnet-5-6", "codex/gpt-6.3-astra"],
      T0,
    ),
    "codex/gpt-6.3-astra",
  );
});
