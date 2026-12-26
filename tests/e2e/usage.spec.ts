import { readFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";
import type { UsageReport } from "../../src/shared/usage";

function example(days: number): UsageReport {
  const now = new Date();
  const records = Array.from({ length: days }, (_, index) => {
    const date = new Date(now);
    date.setDate(date.getDate() - index);
    const amount = ((index * 637) % 101) + 15;
    const codex = index % 3 !== 1;
    return {
      at: date.toISOString(),
      project: codex ? "KES" : "WEB",
      issue: null,
      provider: codex ? "codex" : "claudeAgent",
      model: codex ? "gpt-test" : "=test",
      input: amount * 500,
      cacheRead: amount * 1900,
      cacheWrite: amount * 310,
      output: amount * 250,
      reasoning: amount * 30,
      costUsd: codex ? amount / 50 : null,
      partial: index === 2,
    };
  });
  const limits = [300, 10080].map((minutes, index) => ({
    provider: "codex",
    pool: "codex",
    minutes,
    usedPercent: index ? 28 : 67,
    resetsAt: new Date(now.getTime() + minutes * 30000).toISOString(),
    observedAt: now.toISOString(),
  }));
  return { status: "ready", checkedAt: now.toISOString(), ratesAt: null, skipped: 0, limits, records };
}

test("Tokens navigates, filters, charts, exports and preserves the last report on error", async ({
  page,
}) => {
  let fail = false;
  await page.route("**/api/usage?*", (route) =>
    fail
      ? route.fulfill({ status: 500, json: { error: "Usage unavailable" } })
      : route.fulfill({
          json: example(Number(new URL(route.request().url()).searchParams.get("days"))),
        }),
  );
  await page.goto("/#/team/issues");
  const nav = page.locator(".aside-bottom button");
  await expect(nav.first()).toHaveText("Tokens");
  await expect(nav.nth(1)).toContainText("MCP server");
  await nav.first().click();
  await expect(page).toHaveURL(/#\/team\/tokens$/);
  await expect(page.locator(".usage-metrics")).toContainText("20 of 30 turns priced");
  await expect(page.getByRole("progressbar", { name: "Codex 5-hour usage" })).toHaveAttribute(
    "value",
    "67",
  );
  await expect(page.locator(".usage-column")).toHaveCount(30);
  await page.getByRole("button", { name: "Cost", exact: true }).click();
  await page.locator(".usage-column").last().focus();
  await expect(page.locator(".usage-tooltip")).toContainText("$0.30");
  await page.keyboard.press("ArrowLeft");
  await expect(page.locator(".usage-tooltip")).toContainText("Est. cost —");
  await page.getByRole("button", { name: "Today" }).click();
  await expect(page.locator(".usage-column")).toHaveCount(24);
  await expect(page.locator(".usage-metrics strong").first()).toHaveAttribute("title", "44,400");
  await page.locator(".usage-period button").nth(1).click();
  await expect(page.locator(".usage-column")).toHaveCount(7);
  await page.getByLabel("Filter by project").click();
  await page.getByRole("option", { name: "Kestrel", exact: true }).click();
  await page.getByLabel("Filter by provider").click();
  await page.getByRole("option", { name: "Claude", exact: true }).click();
  await expect(page.locator(".usage-empty")).toContainText("No usage in this selection");
  await page.getByRole("button", { name: "Clear filters" }).click();
  await page.getByLabel("Filter by provider").click();
  await page.getByRole("option", { name: "Claude", exact: true }).click();
  await expect(page.locator(".usage-metrics")).toContainText("No matching prices");
  await expect(page.locator(".usage-metrics")).toContainText("2 turns");
  await page.getByRole("button", { name: "Clear filters" }).click();
  await page.getByLabel("Filter by model").click();
  await page.getByRole("option", { name: "=test" }).click();
  await page.locator(".usage-breakdown").getByText("Models").click();
  await expect(page.locator(".usage-table tbody")).toContainText("=test");
  const download = page.waitForEvent("download");
  await page.getByText("Export CSV").click();
  const csv = await readFile(await (await download).path(), "utf8");
  expect(csv.split("\r\n")).toHaveLength(3);
  expect(csv).toContain('"\'=test"');
  expect(csv).not.toContain("gpt-test");
  fail = true;
  await page.getByLabel("Refresh usage").click();
  await expect(page.getByRole("alert")).toContainText("last successful report");
  await expect(page.locator(".usage-table tbody")).toContainText("=test");
});

test("Tokens fits on a phone and offers an actionable empty state", async ({ page, request }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  let rich = false;
  await page.route("**/api/usage?*", (route) => route.fulfill({ json: example(rich ? 30 : 0) }));
  await page.goto("/#/team/tokens");
  await page.getByText("Manage projects").click();
  await expect(page).toHaveURL(/#\/team\/projects$/);
  rich = true;
  await page.goBack();
  await page.reload();
  await expect(page.getByText("Total tokens")).toBeVisible();
  await expect(page.getByText("67% used")).toBeVisible();
  expect(await page.locator(".usage").evaluate((e) => e.scrollWidth - e.clientWidth)).toBe(0);
  await page.getByText("Export CSV").scrollIntoViewIfNeeded();
  expect((await request.get("/api/usage?workspace=team&days=0")).status()).toBe(400);
  expect((await request.get("/api/usage?workspace=personal&project=KES")).status()).toBe(404);
});
