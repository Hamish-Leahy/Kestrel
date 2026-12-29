import { expect, test } from "@playwright/test";

test("factory Kanban board renders all six lanes, persists mode and settings, and receives live SSE updates", async ({
  page,
  request,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (err) => errors.push(err.message));

  await page.goto("/#/team/issues");
  await page.getByRole("button", { name: "Factory", exact: true }).click();
  await expect(page).toHaveURL(/#\/team\/factory$/);

  const board = page.getByRole("region", { name: "Software factory Kanban board" });
  await expect(board).toBeVisible();
  for (const lane of [
    "Queue",
    "Implementing",
    "Verifying & review",
    "Needs human",
    "Merge queue",
    "Shipped",
  ]) {
    await expect(board.getByRole("region", { name: lane, exact: true })).toBeVisible();
  }

  // Seeded Todo issue appears in Queue.
  const queueLane = board.getByRole("region", { name: "Queue", exact: true });
  await expect(queueLane).toContainText("Add keyboard shortcuts to issue views");

  // Live SSE updates the Factory board without reload when a new issue is created via API.
  const created = await request.post("/api/create?workspace=team", {
    headers: { "x-kestrel": "local" },
    data: {
      project: "KES",
      title: "SSE live factory card",
      status: "Todo",
      priority: "High",
      assignee: "AI",
    },
  });
  expect(created.ok()).toBeTruthy();
  await expect(queueLane).toContainText("SSE live factory card");

  // Mode controls persist across reload.
  const modeGroup = page.getByRole("group", { name: "Factory mode" });
  await modeGroup.getByRole("button", { name: "Draining", exact: true }).click();
  await expect(modeGroup.getByRole("button", { name: "Draining", exact: true })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await page.reload();
  await expect(
    page.getByRole("group", { name: "Factory mode" }).getByRole("button", {
      name: "Draining",
      exact: true,
    }),
  ).toHaveAttribute("aria-pressed", "true");

  // Factory settings modal persists autonomy, concurrency, and verify command.
  await page.getByRole("button", { name: "Factory settings" }).click();
  const settingsDialog = page.getByRole("dialog");
  await expect(settingsDialog).toBeVisible();
  await settingsDialog.getByRole("button", { name: /Auto PR/ }).click();
  await settingsDialog.getByLabel("Max concurrency (1–64)").fill("8");
  await settingsDialog.getByLabel("Verify command").fill("npm test");
  await settingsDialog.getByRole("button", { name: /Save/ }).click();
  await expect(settingsDialog).toHaveCount(0);

  await page.reload();
  await page.getByRole("button", { name: "Factory settings" }).click();
  const reopened = page.getByRole("dialog");
  await expect(reopened.getByRole("button", { name: /Auto PR/ })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await expect(reopened.getByLabel("Max concurrency (1–64)")).toHaveValue("8");
  await expect(reopened.getByLabel("Verify command")).toHaveValue("npm test");
  await reopened.getByRole("button", { name: "Cancel", exact: true }).click();

  expect(errors).toEqual([]);
});

test("factory Cron schedules drawer creates, runs, toggles, and deletes schedules", async ({ page }) => {
  await page.goto("/#/team/factory");
  await page.getByRole("button", { name: /Cron jobs/ }).click();

  const drawer = page.getByRole("dialog");
  await expect(drawer).toBeVisible();
  await drawer.getByRole("button", { name: "New schedule" }).click();
  await drawer.getByLabel("Job name").fill("Five minute sweep");
  await drawer.getByLabel("Schedule (5-field cron or @every interval)").fill("@every 5m");
  await drawer.getByRole("button", { name: "Create schedule" }).click();

  await expect(drawer).toContainText("Five minute sweep");
  await expect(drawer).toContainText("@every 5m");

  // Run now records an execution row in Recent runs.
  await drawer.getByRole("button", { name: "Run now" }).first().click();
  await expect(drawer.locator(".factory-cron-table tbody tr")).toHaveCount(1);
  await expect(drawer.locator(".factory-cron-table tbody")).toContainText("Five minute sweep");

  // Toggle enabled off, then delete cleanly.
  const toggle = drawer.getByLabel("Enable Five minute sweep");
  await expect(toggle).toBeChecked();
  await toggle.click();
  await expect(toggle).not.toBeChecked();
  await expect(drawer).toContainText("Next: Paused");

  await drawer.getByRole("button", { name: "Delete" }).first().click();
  await expect(drawer).not.toContainText("Five minute sweep");
});

test("factory bulk queue and Stop All cancel queued runs and pause the factory", async ({ page }) => {
  await page.goto("/#/team/factory");
  const modeGroup = page.getByRole("group", { name: "Factory mode" });
  await modeGroup.getByRole("button", { name: "Paused", exact: true }).click();

  const queueLane = page
    .getByRole("region", { name: "Software factory Kanban board" })
    .getByRole("region", { name: "Queue", exact: true });
  const checkboxes = queueLane.locator("article input[type='checkbox']");
  await expect(checkboxes.first()).toBeVisible();
  await checkboxes.first().check();

  await page.getByRole("button", { name: "Queue selected" }).click();
  await expect(page.getByRole("status")).toContainText(/Queued 1 issue/);

  await page.getByRole("button", { name: "Stop All" }).click();
  const stopDialog = page.getByRole("dialog");
  await expect(stopDialog).toBeVisible();
  await stopDialog.getByRole("button", { name: "Stop all runs" }).click();
  await expect(stopDialog).toHaveCount(0);
  await expect(modeGroup.getByRole("button", { name: "Paused", exact: true })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
});
