import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { expect, test } from "@playwright/test";
import { statuses } from "../../src/shared/model";

test("list, board and custom dropdown use the same workflow", async ({ page }) => {
  await page.goto("/#/team/issues");
  await expect(page.locator(".group-head h3")).toHaveText(statuses.slice(0, -1));
  await page.getByRole("button", { name: "Board", exact: true }).click();
  await expect(page.locator(".group-head h3")).toHaveText([...statuses]);
  await page.locator(".main-header .primary").click();
  await page.getByLabel("Status", { exact: true }).click();
  await expect(page.getByRole("option")).toHaveText([...statuses]);
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await expect(page.getByLabel("Status", { exact: true })).toHaveText("In progress");
  await page.getByLabel("Assignee", { exact: true }).click();
  await page.getByRole("option", { name: "AI", exact: true }).click();
  await expect(page.getByLabel("Human reviewer", { exact: true })).toHaveText("Local Tester");
  await page.getByLabel("Assignee", { exact: true }).click();
  await page.getByRole("option", { name: "Local Tester" }).click();
  await expect(page.getByText("Human reviewer")).toHaveCount(0);
  await page.getByLabel("Issue title").fill("Persisted test issue");
  await page.getByLabel("Description").fill("Check **rendering**");
  await page.locator("dialog footer .primary").click();
  await expect(page.locator(".drawer h1")).toHaveText("Persisted test issue");
  await page.getByLabel("Comment", { exact: true }).fill("Verified");
  await page.getByLabel("Post comment").click();
  await expect(page.locator(".comment .prose")).toContainText("Verified");
  await page.reload();
  await expect(page.locator(".drawer .prose strong")).toHaveText("rendering");
  await page.getByText("Archive", { exact: true }).last().click();
  await expect(page.locator("dialog").getByText("Restore", { exact: true })).toBeVisible();
  await expect(page.locator("select")).toHaveCount(0);
});
test("Archive all targets only the filtered Done group in the All issues list", async ({
  page,
  request,
}) => {
  for (const [title, status, priority] of [
    ["Task A", "Done", "High"],
    ["Task B", "Done", "High"],
    ["Outside the filter", "Done", "Low"],
    ["Canceled task", "Canceled", "High"],
  ]) {
    const response = await request.post("/api/create?workspace=personal", {
      headers: { "x-kestrel": "local" },
      data: { title, status, priority, project: "PER", assignee: "Me" },
    });
    expect(response.ok()).toBeTruthy();
  }
  await page.goto("/#/personal/mine");
  await page.getByRole("button", { name: "Issues", exact: true }).click();
  const done = page.getByRole("region", { name: "Done", exact: true });
  const archiveAll = page.getByRole("button", { name: "Archive all" });
  await expect(done).toBeVisible();
  await expect(archiveAll).toHaveCount(0);
  await page.getByRole("button", { name: "All issues" }).click();
  await page.getByRole("button", { name: "Board", exact: true }).click();
  await expect(archiveAll).toHaveCount(0);
  await page.getByRole("button", { name: "List", exact: true }).click();
  await expect(archiveAll).toHaveCount(1);
  await expect(done.getByLabel("Add issue to Done")).toBeVisible();
  await page.getByLabel("Filter", { exact: true }).click();
  await page.getByRole("button", { name: "Priority", exact: true }).click();
  await page.getByRole("button", { name: "High", exact: true }).click();
  await done.getByLabel("Collapse Done").click();
  await done.getByText("Archive all").click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("heading")).toHaveText("Archive 2 Done issues?");
  await dialog.getByText("Cancel").click();
  await done.getByText("Archive all").click();
  await dialog.getByText("Archive all").click();
  await expect(page.getByRole("status")).toHaveText("2 issues archived");
  await expect(done).toHaveCount(0);
  await expect(page.getByText("Canceled task")).toBeVisible();
  await page.reload();
  await expect(done.locator(".issue-title")).toHaveText(["Outside the filter"]);
  await page.getByRole("button", { name: "Archive", exact: true }).click();
  await page.getByRole("button", { name: "Issues", exact: true }).click();
  await expect(done.locator(".issue-title")).toHaveCount(2);
  await expect(archiveAll).toHaveCount(0);
  await done
    .getByRole("button", { name: /^Restore / })
    .first()
    .click();
  await expect(done.locator(".issue-title")).toHaveCount(1);
});
test("workspace menu, settings, logos and nested display menu", async ({ page }) => {
  await page.goto("/");
  await page.getByLabel("Switch workspace").click();
  await page.getByLabel("New workspace", { exact: true }).click();
  await page.getByPlaceholder("Workspace name").fill("Test Studio");
  await page.getByLabel("Logo file").setInputFiles("public/kestrel.svg");
  await expect(page.getByAltText("Logo preview")).toBeVisible();
  await page.getByRole("button", { name: "Create workspace" }).click();
  await expect(page.getByText("General", { exact: true })).toBeVisible();
  await expect(page.locator(".workspace-logo")).toHaveCount(1);
  await page.getByText("Settings", { exact: true }).click();
  await page.getByText("AI agents", { exact: true }).click();
  await page.getByLabel("Model provider", { exact: true }).click();
  await page.getByRole("option", { name: "Claude Code", exact: true }).click();
  await page.getByLabel("Default model", { exact: true }).click();
  await page.getByRole("option", { name: "claude-sonnet-5-6" }).click();
  await page.getByText("Appearance", { exact: true }).click();
  await page.getByLabel("Theme", { exact: true }).click();
  await page.getByRole("option", { name: "Dark" }).click();
  await page.getByText("Save changes").click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "Dark");
  const state = await (await page.request.get("/api/state?workspace=personal")).json();
  expect(state.options.defaultModel).toBe("claudeAgent/claude-sonnet-5-6");
  await page.getByRole("button", { name: "All issues" }).click();
  await page.getByLabel("Display", { exact: true }).click();
  await page.locator(".display-settings .dropdown").first().click();
  await page.getByRole("option", { name: "Assignee" }).click();
  await expect(page.locator(".display-settings .dropdown").first()).toHaveText("Assignee");
});
test("project archive, restore and confirmed bulk delete", async ({ page }) => {
  await page.goto("/#/team/projects");
  const row = page.locator(".project-row").filter({ hasText: "Infrastructure" });
  await row.getByText("Archive", { exact: true }).click();
  await page.getByText("Archive project", { exact: true }).click();
  await page.getByText("Restore", { exact: true }).click();
  await page.getByText("Restore project", { exact: true }).click();
  await row.getByRole("checkbox").check();
  await page.getByLabel("Select Website").check();
  await page.getByText("Delete selected").click();
  await expect(page.getByRole("button", { name: "Delete projects" })).toBeDisabled();
  await page.getByPlaceholder("DELETE 2").fill("DELETE 2");
  await page.getByRole("button", { name: "Delete projects" }).click();
  await expect(page.locator(".project-row")).toHaveCount(1);
  await page.reload();
  await expect(page.locator(".project-row")).toHaveCount(1);
});
test("MCP and HTTP use one database, with scoped writes and stale edit protection", async ({
  request,
}) => {
  const config = (await (await request.get("/api/config?workspace=personal")).json()).mcpServers.kestrel;
  expect(config.env.KESTREL_HOME).toContain("kestrel-ui-");
  const client = new Client({ name: "browser-test", version: "1" });
  try {
    await client.connect(new StdioClientTransport(config));
    const created = await client.callTool({
      name: "create_issue",
      arguments: { workspace: "personal", project: "PER", title: "Agent task", assignee: "AI" },
    });
    expect(created.isError).toBeFalsy();
    const claimed = await client.callTool({ name: "claim_next", arguments: { workspace: "personal" } });
    expect(claimed.structuredContent).toHaveProperty("claimed.issue.status", "In progress");
    const { issues } = await (await request.get("/api/state?workspace=personal")).json();
    expect(issues[0].status).toBe("In progress");
    const stale = await client.callTool({
      name: "update_issue",
      arguments: { workspace: "personal", key: issues[0].key, changes: { title: "Wrong" }, version: 1 },
    });
    expect(stale.isError).toBe(true);
    const cross = await client.callTool({
      name: "get_issue",
      arguments: { workspace: "team", key: issues[0].key },
    });
    expect(cross.isError).toBe(true);
  } finally {
    await client.close();
  }
  const denied = await request.post("/api/create?workspace=team", {
    headers: { origin: "https://example.org", "x-kestrel": "local" },
    data: { title: "Cross site", project: "KES" },
  });
  expect(denied.status()).toBe(403);
});
test("narrow layout supports search and opening a result", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/#/team/home");
  await page.getByLabel("Open sidebar").click();
  await page
    .getByRole("navigation")
    .getByRole("button", { name: /^Search\b/ })
    .click();
  await page.getByLabel("Search issues").fill("Keyboard shortcuts");
  await page.keyboard.press("Enter");
  await expect(page.locator(".drawer h1")).toContainText("keyboard shortcuts");
  await expect(page.locator(".drawer .dropdown").first()).toBeVisible();
});

test("command menu ranks title matches first and highlights them", async ({ page, request }) => {
  const post = (path: string, data: object) =>
    request.post(`/api/${path}?workspace=team`, { headers: { "x-kestrel": "local" }, data });
  await post("create-plan", { title: "Release notes", description: "Mention the zeppelin launch" });
  await post("create", { title: "Moor the zeppelin", project: "KES" });
  await page.goto("/#/team/home");
  await page.keyboard.press("ControlOrMeta+k");
  await page.getByLabel("Search issues").fill("zep");
  const rows = page.locator(".results > button").filter({ has: page.locator("mark") });
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0)).toContainText("Moor the zeppelin");
  await expect(rows.nth(1).locator(".match-excerpt mark")).toHaveText("zeppelin");
  await page.screenshot({ path: test.info().outputPath("search.png") });
  await page.getByLabel("Search issues").fill("qqqq");
  await expect(page.locator(".results")).toContainText("No matches");
});

test("Mark reviewed previews the exact PR and keeps In review until merge confirmation", async ({
  page,
  request,
}) => {
  const { issues } = await (await request.get("/api/state?workspace=team")).json();
  const key = issues[0].key;
  let stage = "ready";
  const branch = "kestrel/test-1-abcdef12";
  const repo = "example/project";
  const item = () => ({
    ...issues[0],
    archived: false,
    example: false,
    sessionStatus: "completed",
    assignee: "AI",
    reviewer: "Local Tester",
    status: stage === "merged" ? "Done" : "In review",
    prStatus: stage === "ready" ? null : stage === "waiting" ? "Waiting" : "Merged",
    prNumber: stage === "ready" ? null : 77,
    prRepo: repo,
  });
  await page.route("**/api/state?*", async (route) => {
    const response = await route.fetch();
    const data = await response.json();
    await route.fulfill({ json: { ...data, issues: [item()] } });
  });
  await page.route("**/api/session?*", async (route) =>
    route.fulfill({ json: { key, branch, status: "completed" } }),
  );
  await page.route("**/api/review-preview?*", async (route) =>
    route.fulfill({
      json: {
        branch,
        repo,
        title: "Resolve issue",
        body: "Test evidence",
        head: "a".repeat(40),
        tree: "b".repeat(40),
        base: "c".repeat(40),
        files: ["fix.ts"],
        stats: "1 file changed",
      },
    }),
  );
  await page.route("**/api/review?*", async (route) => {
    const posted = route.request().postDataJSON();
    expect(posted).toMatchObject({
      key,
      branch,
      repo,
      title: "Reviewed change",
      body: "Test evidence",
      tree: "b".repeat(40),
    });
    stage = "waiting";
    await route.fulfill({ json: item() });
  });
  await page.goto(`/#/team/reviews/${key}`);
  const panel = page.getByRole("region", { name: "Pull request" });
  await panel.getByText("1 file changed").click();
  await expect(panel).toContainText("fix.ts");
  await panel.getByText("Preview and edit PR details").click();
  await panel.getByLabel("PR title").fill("Reviewed change");
  await panel.getByRole("button", { name: "Mark reviewed" }).click();
  await expect(panel.getByText("Auto-merge pending")).toBeVisible();
  await expect(page.getByLabel("Status", { exact: true })).toHaveText("In review");
  await expect(panel.getByRole("link")).toHaveAttribute(
    "href",
    "https://github.com/example/project/pull/77",
  );
  stage = "merged";
  await page.reload();
  await expect(panel.getByText("Merged", { exact: true })).toBeVisible();
  await expect(page.getByLabel("Status", { exact: true })).toHaveText("Done");
  await expect(panel.getByText("Mark reviewed")).toHaveCount(0);
});

test("the sidebar avatar edits the local profile separately from Settings", async ({ page }) => {
  await page.goto("/");
  const dialog = page.getByRole("dialog");
  const profile = page.getByRole("button", { name: /^Edit profile for / });
  await profile.click();
  await expect(dialog.getByRole("heading", { name: "My profile" })).toBeVisible();
  await expect(dialog.getByLabel("Workspace name")).toHaveCount(0);
  const name = dialog.getByLabel("Display name");
  const save = dialog.getByRole("button", { name: "Save changes" });
  await expect(name).toHaveValue("Local Tester");
  await name.fill("   ");
  await expect(save).toBeDisabled();
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await profile.click();
  await expect(name).toHaveValue("Local Tester");
  await name.fill("Alex Rivera");
  await expect(dialog.locator(".avatar")).toHaveText("AR");
  await save.click();
  await expect(profile).toContainText("Alex Rivera");
  await expect(profile.locator(".avatar")).toHaveText("AR");

  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await expect(dialog.getByLabel("Workspace name")).toBeVisible();
  await expect(name).toHaveCount(0);
  await save.click();
  await expect(dialog).toHaveCount(0);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await page.getByLabel("Open sidebar").click();
  await profile.click();
  await expect(name).toHaveValue("Alex Rivera");
  await name.fill("Local Tester");
  await name.press("Enter");
  await expect(profile).toContainText("Local Tester");
});

test("linked diffs highlight code and persist inline comments on the correct side", async ({
  page,
  request,
}) => {
  const { issues } = await (await request.get("/api/state?workspace=team")).json();
  const { key, project } = issues[0];
  const id = "a".repeat(40);
  await page.route("**/api/git?*", (route) =>
    route.fulfill({
      json: [{ project, refs: [{ project, type: "commit", id, title: key, keys: [key] }] }],
    }),
  );
  await page.route("**/api/diff?*", (route) =>
    route.fulfill({
      json: {
        base: "b".repeat(40),
        target: id,
        files: [
          { path: "example.ts", patch: "@@ -4 +4 @@\n-const before = 1;\n+const after = 2;\n" },
          { path: "other.ts", patch: "@@ -4 +4 @@\n-const other = 3;\n+const next = 4;\n" },
        ],
      },
    }),
  );
  await page.goto(`/#/team/issues/${key}`);
  const open = page.getByRole("button", { name: "View diff" });
  await open.click();
  const viewer = page.locator(".diff-view");
  await expect(viewer.locator(".hljs-keyword").first()).toHaveText("const");
  await viewer.getByRole("button", { name: "Comment on old line 4" }).click();
  await viewer.getByLabel("Line comment").fill("Check this value");
  await viewer.getByRole("button", { name: "Add comment" }).click();
  await expect(viewer.locator(".diff-note p")).toHaveText("Check this value");
  await viewer.getByLabel("Changed file").click();
  await page.getByRole("option", { name: "other.ts" }).click();
  await expect(viewer.getByLabel("Changed file")).toHaveText("other.ts");
  await expect(viewer.locator(".diff-note")).toHaveCount(0);
  await viewer.getByLabel("Close", { exact: true }).click();
  // Activity lists the newest event first.
  await expect(page.locator(".event.comment").first()).toContainText("example.ts · old 4");
  await expect(page.locator(".event.comment").first()).not.toContainText("/diff/");
  await page.reload();
  await open.click();
  await expect(viewer.locator('[data-sign="-"] + .diff-note')).toContainText("Check this value");
});

test("Settings schedule backups and a failed scheduled run raises an alert", async ({
  page,
  request,
}) => {
  await page.goto("/#/personal/home");
  const dialog = page.getByRole("dialog");
  const openData = async () => {
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await dialog.getByRole("button", { name: "Data", exact: true }).click();
  };
  await openData();
  await expect(dialog.getByText("Schedule · Off")).toBeVisible();
  await expect(dialog.getByText("Last scheduled backup · None yet")).toBeVisible();
  await expect(dialog.getByText(/^Backups folder · /)).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Back up now" })).toBeVisible();
  await dialog.getByLabel("Back up automatically").check();
  await dialog.getByLabel("Interval (hours)").fill("12");
  await dialog.getByLabel("Retention", { exact: true }).click();
  await page.getByRole("option", { name: "Keep snapshots for some days" }).click();
  await dialog.getByLabel("Days to keep (1–3650)").fill("45");
  await dialog.getByRole("button", { name: "Save changes" }).click();
  await expect(dialog).toHaveCount(0);
  const { options } = await (await request.get("/api/state?workspace=personal")).json();
  expect(options.backups).toEqual({
    enabled: true,
    intervalHours: 12,
    retention: { kind: "days", days: 45 },
  });

  const failedAt = new Date().toISOString();
  await page.route("**/api/state?*", async (route) => {
    const response = await route.fetch();
    const state = await response.json();
    state.backup = {
      state: "failed",
      startedAt: failedAt,
      finishedAt: failedAt,
      error: "Couldn't save a backup: disk full",
    };
    await route.fulfill({ response, json: state });
  });
  await page.reload();
  const alert = page.getByRole("alert").filter({ hasText: "Scheduled backup failed" });
  await expect(alert).toContainText("disk full");
  await alert.getByRole("button", { name: "Review backups" }).click();
  await expect(dialog.getByRole("button", { name: "Data", exact: true })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await expect(dialog.getByText("Schedule · Every 12 hours, keeping 45 days")).toBeVisible();
  await expect(dialog.getByLabel("Days to keep (1–3650)")).toHaveValue("45");
  await dialog.getByLabel("Back up automatically").uncheck();
  await dialog.getByRole("button", { name: "Save changes" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(alert).toHaveCount(0);
});
