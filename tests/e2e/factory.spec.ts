import { expect, type Page, test } from "@playwright/test";

const laneLabels = [
  "Queue",
  "Implementing",
  "Verifying & review",
  "Needs human",
  "Merge queue",
  "Shipped",
] as const;

function trackPageHealth(page: Page) {
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  const failedRequests: string[] = [];
  const badResponses: string[] = [];

  page.on("console", (msg) => {
    if (msg.type() !== "error") return;
    // Zod v4 probes Function("") on module load; Kestrel's strict default-src 'self' CSP logs this fallback note.
    if (msg.text().includes("Note that 'script-src' was not explicitly set")) return;
    consoleErrors.push(msg.text());
  });
  page.on("pageerror", (error) => {
    pageErrors.push(error.message);
  });
  page.on("requestfailed", (req) => {
    const errorText = req.failure()?.errorText ?? "unknown";
    if (req.url().includes("/api/factory/stream") && errorText === "net::ERR_ABORTED") return;
    failedRequests.push(`${req.method()} ${req.url()} (${errorText})`);
  });
  page.on("response", (res) => {
    if (res.status() >= 400) badResponses.push(`${res.status()} ${res.url()}`);
  });

  return {
    assertClean() {
      expect(consoleErrors, "unexpected console errors").toEqual([]);
      expect(pageErrors, "unexpected page errors").toEqual([]);
      expect(failedRequests, "unexpected failed requests").toEqual([]);
      expect(badResponses, "unexpected HTTP >=400 responses").toEqual([]);
    },
  };
}

function metricCard(page: Page, label: string) {
  return page
    .getByRole("region", { name: "Factory telemetry" })
    .locator(".factory-metric")
    .filter({ has: page.locator("span", { hasText: label }) });
}

test("Factory Kanban renders all 6 lanes, seeded cards, and live SSE updates cleanly", async ({
  page,
  request,
}) => {
  const health = trackPageHealth(page);
  const sseResponsePromise = page.waitForResponse(
    (res) => res.url().includes("/api/factory/stream?workspace=team") && res.status() === 200,
  );

  await page.goto("/#/team/issues");
  await page.getByRole("navigation").getByRole("button", { name: "Factory", exact: true }).click();
  await expect(page).toHaveURL(/#\/team\/factory$/);

  const sseResponse = await sseResponsePromise;
  expect(sseResponse.headers()["content-type"]).toContain("text/event-stream");
  await expect(page.locator(".factory-stream-pill")).toHaveText("Live");
  await expect(page.locator(".factory-stream-pill")).toHaveAttribute("data-live", "true");

  await expect(page.locator(".factory-lane-head h3")).toHaveText([...laneLabels]);

  const queueLane = page.getByRole("region", { name: "Queue", exact: true });
  await expect(queueLane).toContainText("Add keyboard shortcuts to issue views");
  await expect(queueLane).toContainText("Sample Backlog");
  await expect(queueLane).toContainText("Sample In progress");
  await expect(page.getByRole("region", { name: "Needs human", exact: true })).toContainText(
    "Sample In review",
  );
  await expect(page.getByRole("region", { name: "Shipped", exact: true })).toContainText("Sample Done");

  const liveTitle = "Live SSE synced factory task";
  const created = await request.post("/api/create?workspace=team", {
    headers: { "x-kestrel": "local" },
    data: { project: "KES", title: liveTitle, status: "Todo", assignee: "Unassigned" },
  });
  expect(created.ok()).toBeTruthy();

  await expect(queueLane).toContainText(liveTitle, { timeout: 2000 });
  health.assertClean();
});

test("Factory mode transitions persist across reload in SQLite", async ({ page }) => {
  const health = trackPageHealth(page);
  await page.goto("/#/team/factory");
  await expect(page.locator(".factory-stream-pill")).toHaveText("Live");

  const modeGroup = page.getByRole("group", { name: "Factory mode" });
  const paused = modeGroup.getByRole("button", { name: "Paused", exact: true });
  const running = modeGroup.getByRole("button", { name: "Running", exact: true });
  const draining = modeGroup.getByRole("button", { name: "Draining", exact: true });

  await expect(paused).toHaveAttribute("aria-pressed", "true");

  await running.click();
  await expect(running).toHaveAttribute("aria-pressed", "true");
  await page.reload();
  await expect(running).toHaveAttribute("aria-pressed", "true");

  await draining.click();
  await expect(draining).toHaveAttribute("aria-pressed", "true");
  await page.reload();
  await expect(draining).toHaveAttribute("aria-pressed", "true");

  await paused.click();
  await expect(paused).toHaveAttribute("aria-pressed", "true");
  await page.reload();
  await expect(paused).toHaveAttribute("aria-pressed", "true");

  health.assertClean();
});

test("Factory settings modal persists concurrency, verify command, and autonomy", async ({ page }) => {
  const health = trackPageHealth(page);
  await page.goto("/#/team/factory");
  await expect(page.locator(".factory-stream-pill")).toHaveText("Live");

  await page.getByRole("button", { name: "Factory settings" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("heading", { name: /Factory settings/ })).toBeVisible();

  await dialog.getByRole("button", { name: /Auto PR/ }).click();
  await expect(dialog.getByRole("button", { name: /Auto PR/ })).toHaveAttribute("aria-pressed", "true");
  await dialog.getByLabel("Max concurrency (1–64)").fill("8");
  await dialog.getByLabel("Verify command").fill("npm test");
  await dialog.getByRole("button", { name: "Save settings" }).click();

  await expect(dialog).toHaveCount(0);
  await expect(metricCard(page, "Active slots").locator("strong")).toHaveText("0 / 8");

  await page.reload();
  await expect(metricCard(page, "Active slots").locator("strong")).toHaveText("0 / 8");

  await page.getByRole("button", { name: "Factory settings" }).click();
  await expect(dialog.getByRole("button", { name: /Auto PR/ })).toHaveAttribute("aria-pressed", "true");
  await expect(dialog.getByLabel("Max concurrency (1–64)")).toHaveValue("8");
  await expect(dialog.getByLabel("Verify command")).toHaveValue("npm test");
  await dialog.getByRole("button", { name: "Cancel" }).click();

  health.assertClean();
});

test("Cron drawer creates, runs now, toggles, and deletes a dispatch sweep job", async ({
  page,
  request,
}) => {
  const health = trackPageHealth(page);
  await page.goto("/#/team/factory");
  await expect(page.locator(".factory-stream-pill")).toHaveText("Live");

  const cronButton = page.getByRole("button", { name: /Cron jobs/ });
  await cronButton.click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("heading", { name: "Cron schedules" })).toBeVisible();

  await dialog.getByRole("button", { name: "New schedule" }).click();
  await dialog.getByLabel("Job name").fill("Five-minute sweep");
  await dialog.getByLabel("Cron job kind").click();
  await page.getByRole("option", { name: "Dispatch sweep (dispatch_sweep)" }).click();
  await dialog.getByRole("textbox", { name: /^Schedule/ }).fill("@every 5m");
  await dialog.getByRole("button", { name: "Create schedule" }).click();

  const jobItem = dialog.locator(".factory-cron-item").filter({ hasText: "Five-minute sweep" });
  await expect(jobItem).toBeVisible();
  await expect(jobItem).toContainText("dispatch_sweep");
  await expect(jobItem.locator("code")).toHaveText("@every 5m");
  await expect(cronButton.locator(".factory-count-badge")).toHaveText("1");

  await jobItem.getByRole("button", { name: "Run now" }).click();
  const historyRow = dialog
    .locator(".factory-cron-table tbody tr")
    .filter({ hasText: "Five-minute sweep" })
    .first();
  await expect(historyRow).toBeVisible();
  await expect(historyRow).toContainText("ok");
  await expect(historyRow).toContainText("Queue already synced");

  const toggle = jobItem.getByLabel("Enable Five-minute sweep");
  await expect(toggle).toBeChecked();
  await toggle.click();
  await expect(toggle).not.toBeChecked();
  await expect(jobItem).toContainText("Next: Paused");
  await expect(cronButton.locator(".factory-count-badge")).toHaveText("0");

  await jobItem.getByRole("button", { name: "Delete" }).click();
  await expect(jobItem).toHaveCount(0);
  await dialog.getByRole("button", { name: "Close", exact: true }).click();

  const badCron = await request.post("/api/factory/crons?workspace=team", {
    headers: { "x-kestrel": "local" },
    data: {
      action: "create",
      job: { name: "Invalid", schedule: "@every 2s", kind: "dispatch_sweep" },
    },
  });
  expect(badCron.status()).toBe(400);

  const crossSiteSse = await request.get("/api/factory/stream?workspace=team", {
    headers: { origin: "https://example.org" },
  });
  expect(crossSiteSse.status()).toBe(403);

  const missingSpaceSse = await request.get("/api/factory/stream?workspace=ghost");
  expect(missingSpaceSse.status()).toBe(404);

  health.assertClean();
});

test("Bulk queue enqueues runs, updates telemetry, and Stop All cancels runs and pauses mode", async ({
  page,
}) => {
  const health = trackPageHealth(page);
  await page.goto("/#/team/factory");
  await expect(page.locator(".factory-stream-pill")).toHaveText("Live");

  const modeGroup = page.getByRole("group", { name: "Factory mode" });
  const paused = modeGroup.getByRole("button", { name: "Paused", exact: true });
  const draining = modeGroup.getByRole("button", { name: "Draining", exact: true });

  // Switch to Draining so Stop All visibly resets mode back to Paused while keeping queued runs deterministic.
  await draining.click();
  await expect(draining).toHaveAttribute("aria-pressed", "true");

  const queueLane = page.getByRole("region", { name: "Queue", exact: true });
  const firstCard = queueLane
    .locator(".factory-card")
    .filter({ hasText: "Add keyboard shortcuts to issue views" });
  const secondCard = queueLane.locator(".factory-card").filter({ hasText: "Sample Backlog" });

  await firstCard.getByRole("checkbox").check();
  await secondCard.getByRole("checkbox").check();

  const bulkBar = page.getByRole("group", { name: "Selected factory cards" });
  await expect(bulkBar).toContainText("2 selected");
  await bulkBar.getByRole("button", { name: "Queue selected" }).click();

  await expect(metricCard(page, "Queued").locator("strong")).toHaveText("2");
  await expect(firstCard).toContainText("Queued");
  await expect(secondCard).toContainText("Queued");

  await page.getByRole("button", { name: "Stop All" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("2 queued");
  await dialog.getByRole("button", { name: "Stop all runs" }).click();

  await expect(dialog).toHaveCount(0);
  await expect(metricCard(page, "Queued").locator("strong")).toHaveText("0");
  await expect(paused).toHaveAttribute("aria-pressed", "true");
  await expect(firstCard).toContainText("Canceled");
  await expect(secondCard).toContainText("Canceled");

  await page.reload();
  await expect(paused).toHaveAttribute("aria-pressed", "true");
  await expect(metricCard(page, "Queued").locator("strong")).toHaveText("0");

  health.assertClean();
});
