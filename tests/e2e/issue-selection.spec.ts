import { type APIRequestContext, expect, test } from "@playwright/test";
import type { Issue, State } from "../../src/shared/model";

async function workspace(request: APIRequestContext, name: string) {
  const headers = { "x-kestrel": "local" };
  const response = await request.post("/api/workspaces?workspace=team", {
    headers,
    data: { name, logo: null },
  });
  const { id } = await response.json();
  const state = async (): Promise<State> => (await request.get(`/api/state?workspace=${id}`)).json();
  const project = (await state()).projects[0].key;
  async function create(title: string, extra: Partial<Issue> = {}): Promise<Issue> {
    const result = await request.post(`/api/create?workspace=${id}`, {
      headers,
      data: { project, title, ...extra },
    });
    expect(result.ok()).toBeTruthy();
    return result.json();
  }
  return { create, state, url: `/#/${id}/issues` };
}

test("selection spans list sections and board columns, respects filters and supports bulk archive, restore and delete", async ({
  page,
  request,
}) => {
  const { create, url, state } = await workspace(request, "Issue selection");
  const a = await create("First task", { priority: "High" });
  const b = await create("Second task");
  await create("Already done", { status: "Done", priority: "High" });
  await page.goto(url);
  const bar = page.getByRole("group", { name: "Selected issues" });
  const dialog = page.getByRole("dialog");
  const group = page.getByLabel("Select all in Todo");
  await expect(bar).toHaveCount(0);
  await page.getByLabel(`Select ${a.key}`).check();
  await expect(bar).toContainText("1 selected");
  await expect(group).toBeChecked({ indeterminate: true });
  await expect(bar.getByText("Force stop")).toBeDisabled();
  await page.getByLabel("Collapse Todo").click();
  await group.check();
  await expect(bar).toContainText("2 selected");
  await page.getByLabel("Select all in Done").check();
  await group.uncheck();
  await expect(bar).toContainText("1 selected");
  await bar.getByText("Select all 3").click();
  await page.getByRole("button", { name: "Board", exact: true }).click();
  await expect(page.locator(".card :checked")).toHaveCount(3);
  await page.getByLabel("Filter", { exact: true }).click();
  await page.getByRole("button", { name: "Priority", exact: true }).click();
  await page.getByRole("button", { name: "High", exact: true }).click();
  await expect(bar).toContainText("2 selected");
  await page.getByText("Clear all", { exact: true }).click();
  await expect(page.getByLabel(`Select ${b.key}`)).not.toBeChecked();
  await bar.getByText("Archive").click();
  await expect(dialog).toContainText("Archive 2 issues?");
  await expect(dialog).not.toContainText(b.title);
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(bar).toContainText("2 selected");
  await bar.getByText("Archive").click();
  await dialog.getByText("Archive", { exact: true }).click();
  await expect(bar).toHaveCount(0);
  const status = page.getByRole("status");
  await expect(status).toContainText("2 issues archived");
  await status.getByRole("button", { name: "Undo" }).click();
  await expect(status).toHaveText("2 issues restored");
  await page.getByLabel(`Select ${a.key}`).check();
  await page.getByLabel("Select all in Done").check();
  await expect(bar).toContainText("2 selected");
  await bar.getByText("Archive").click();
  await dialog.getByText("Archive", { exact: true }).click();
  await expect(page.locator(".card .issue-title")).toHaveText([b.title]);
  await page.getByRole("button", { name: "Archive", exact: true }).click();
  await page.getByRole("button", { name: "Issues", exact: true }).click();
  await group.check();
  await bar.getByText("Select all 2").click();
  await bar.getByText("Restore").click();
  await dialog.getByText("Restore", { exact: true }).click();
  await expect(page.getByText("Archive is empty")).toBeVisible();
  await page.getByRole("button", { name: "All issues", exact: true }).click();
  await page.getByRole("button", { name: "List", exact: true }).click();
  await group.check();
  await bar.getByText("Delete").click();
  await expect(dialog.getByText("Delete", { exact: true })).toBeDisabled();
  await dialog.getByPlaceholder("DELETE 2").fill("DELETE 2");
  await dialog.getByText("Delete", { exact: true }).click();
  await expect(page.getByRole("status")).toHaveText("2 issues deleted");
  await page.reload();
  await expect(page.locator(".issue-title")).toHaveText(["Already done"]);
  expect((await state()).issues.map((i) => i.title)).toEqual(["Already done"]);
});

test("mobile selection includes every matching row beyond Show more and stops only queued work", async ({
  page,
  request,
}) => {
  const { create, url, state } = await workspace(request, "Large issue section");
  const blocker = await create("Blocker", { status: "Backlog" });
  const queued = await create("Blocked queue item", { assignee: "AI", blockedBy: blocker.key });
  for (let n = 0; n < 75; n++) await create(`Task ${n}`);
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto(url);
  const bar = page.getByRole("group", { name: "Selected issues" });
  await expect(page.getByText(/Show more · 1 remaining/)).toBeVisible();
  await page.getByLabel("Select all in Todo").check();
  await expect(bar).toContainText("76 selected");
  await expect(bar.getByText("Delete")).toBeInViewport();
  await bar.getByText("Force stop").click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("heading")).toHaveText("Force stop work on 1 issue?");
  await expect(dialog).toContainText(queued.title);
  await dialog.getByText("Force stop", { exact: true }).click();
  await expect(bar.getByText("Force stop")).toBeDisabled();
  const issues = (await state()).issues;
  expect(issues.find((i) => i.key === queued.key)).toMatchObject({
    jobStatus: null,
    assignee: "Unassigned",
    status: "Todo",
  });
  expect(issues.filter((i) => i.version > 1).map((i) => i.key)).toEqual([queued.key]);
  await page.keyboard.press("Escape");
  await expect(bar).toHaveCount(0);
});

test("a confirmed selection is versioned even when the list refreshes in the background", async ({
  page,
  request,
}) => {
  const { create, state, url } = await workspace(request, "Stale issue selection");
  const item = await create("Selected");
  await create("Also selected");
  await page.goto(url);
  await page.getByLabel("Select all in Todo").check();
  await page.getByRole("group", { name: "Selected issues" }).getByText("Archive").click();
  const { workspace: id } = await state();
  await request.post(`/api/update?workspace=${id}`, {
    headers: { "x-kestrel": "local" },
    data: { key: item.key, version: item.version, changes: { title: "Concurrent edit" } },
  });
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(page.locator(".issue-title").getByText("Concurrent edit")).toHaveCount(1);
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText(item.title);
  await dialog.getByText("Archive", { exact: true }).click();
  await expect(dialog.getByRole("alert")).toContainText("changed elsewhere");
  expect((await state()).issues.every((i) => !i.archived)).toBe(true);
});
