import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { expect, test } from "@playwright/test";
import { planKinds } from "../../src/shared/model";

test("split New item remembers the selected type across pages, workspaces and reloads", async ({
  page,
}) => {
  await page.goto("/");
  const primary = page.getByRole("button", { name: "New item", exact: true });
  const arrow = page.getByRole("button", { name: "Choose item type" });
  const choices = page.locator(".new-item-menu");
  const dialog = page.locator("dialog[open]");
  await arrow.click();
  await expect(choices.getByRole("button")).toHaveCount(planKinds.length + 1);
  await choices.getByRole("button", { name: "Bug", exact: true }).click();
  await expect(dialog.getByRole("heading")).toHaveText("New bug");
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Git activity" }).click();
  await primary.click();
  await expect(dialog.getByRole("heading")).toHaveText("New bug");
  await page.keyboard.press("Escape");
  await page.goto("/#/personal/projects");
  await page.reload();
  await expect(primary).toHaveAttribute("title", "New bug (N)");
  await page.keyboard.press("n");
  await expect(dialog.getByRole("heading")).toHaveText("New bug");
  await dialog.getByRole("button", { name: "Note", exact: true }).click();
  await page.keyboard.press("Escape");
  await arrow.click();
  await expect(choices.getByRole("button", { name: "Note", exact: true })).toContainText("Default");
  await page.keyboard.press("Home");
  await page.keyboard.press("Enter");
  await expect(dialog.getByLabel("Issue title")).toBeVisible();
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Home" }).click();
  await primary.click();
  await expect(dialog.getByLabel("Issue title")).toBeVisible();
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Features", exact: true }).click();
  await expect(page.locator(".hub-filters").getByRole("button", { name: "New feature" })).toHaveCount(0);
  await primary.click();
  await expect(dialog.getByRole("heading")).toHaveText("New feature");
  await page.keyboard.press("Escape");
  await arrow.click();
  await choices.getByRole("button", { name: "Bug", exact: true }).click();
  await expect(dialog.getByRole("heading")).toHaveText("New bug");
  await page.keyboard.press("Escape");
  await page.keyboard.press("n");
  await expect(dialog.getByRole("heading")).toHaveText("New feature");
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "All issues", exact: true }).click();
  await primary.click();
  await expect(dialog.getByLabel("Issue title")).toBeVisible();
  await page.keyboard.press("Escape");
});

test("capture a plan, move it, preview the brief, archive, restore and turn it into one issue", async ({
  page,
}) => {
  await page.goto("/#/personal/home");
  const dialog = page.locator("dialog[open]");
  const title = "Recover the last open tab";
  await page.getByRole("button", { name: "Roadmap", exact: true }).click();
  await page.getByRole("button", { name: "New idea", exact: true }).click();
  await dialog.getByLabel("Plan title").fill(title);
  await dialog.getByLabel("Description").fill("Return to where I left off");
  await dialog.getByLabel("Acceptance criteria").fill("Reopen on launch");
  await dialog.getByText("AI brief", { exact: false }).first().click();
  await expect(dialog.locator("pre")).toContainText("Reopen on launch");
  await dialog.getByRole("button", { name: "Save idea" }).click();
  const item = page.locator(".plan-card").filter({ hasText: title });
  await expect(item).toBeVisible();
  const next = page.getByRole("region", { name: "Next", exact: true });
  await item.dragTo(next);
  await expect(next.getByText(title)).toBeVisible();
  await item.click();
  await dialog.getByRole("button", { name: "Feature", exact: true }).click();
  await dialog.getByRole("button", { name: "Save changes" }).click();
  await expect(item).toContainText("Feature");
  await page.reload();
  await page.getByRole("button", { name: "Roadmap", exact: true }).click();
  await item.click();
  await dialog.getByRole("button", { name: "Archive", exact: true }).click();
  await page.getByRole("button", { name: "Archived", exact: true }).click();
  await page.locator(".home-row").filter({ hasText: title }).click();
  await dialog.getByRole("button", { name: "Restore" }).click();
  await page.getByRole("button", { name: "Roadmap", exact: true }).click();
  await page.getByLabel("Search roadmap").fill("on launch");
  await item.click();
  await dialog.getByRole("button", { name: "Turn into issue" }).click();
  await dialog.getByLabel("Issue project").click();
  await page.getByRole("option", { name: "Personal" }).click();
  await dialog.getByRole("button", { name: "Create issue" }).click();
  await expect(dialog.locator("h1")).toHaveText(title);
  await expect(dialog.getByLabel("Status", { exact: true })).toHaveText("Todo");
  await expect(dialog.getByLabel("Assignee", { exact: true })).toHaveText("Unassigned");
  await expect(dialog.locator(".description")).toContainText("Reopen on launch");
  await dialog.getByRole("link", { name: "Original feature" }).click();
  await expect(dialog.getByLabel("Plan title")).toHaveValue(title);
  await expect(dialog.getByLabel("Plan title")).toHaveAttribute("readonly", "");
  await expect(dialog.getByRole("button", { name: /Open PER-/ })).toBeVisible();
});

test("MCP plans share the HTTP workspace, version checks and write permissions", async ({ request }) => {
  const workspace = "personal";
  const config = (await (await request.get("/api/config?workspace=personal")).json()).mcpServers.kestrel;
  const client = new Client({ name: "planning-test", version: "1" });
  const headers = { "x-kestrel": "local" };
  const state = await (await request.get("/api/state?workspace=personal")).json();
  const settings = {
    name: state.name,
    info: state.spaces.find((s: { id: string }) => s.id === workspace),
    options: state.options,
  };
  try {
    await client.connect(new StdioClientTransport(config));
    const call = (name: string, args: object) =>
      client.callTool({ name, arguments: { workspace, ...args } });
    await client.callTool({ name: "list_workspaces", arguments: {} });
    const created = await call("create_plan", { title: "Local outline", kind: "Note" });
    expect(created.isError).toBeFalsy();
    const { id, version } = (created.structuredContent as { plan: { id: number; version: number } })
      .plan;
    expect((await call("search_plans", { query: "Local outline" })).structuredContent).toMatchObject({
      total: 1,
    });
    expect((await call("get_plan", { workspace: "team", id })).isError).toBeTruthy();
    expect(
      (await call("update_plan", { id, version, changes: { horizon: "Next" } })).isError,
    ).toBeFalsy();
    const item = await (await request.get(`/api/plan?workspace=personal&id=${id}`)).json();
    expect(item.horizon).toBe("Next");
    const stale = await request.post("/api/update-plan?workspace=personal", {
      headers,
      data: { id, version, changes: { title: "Stale" } },
    });
    expect(stale.status()).toBe(409);
    expect(
      (await call("promote_plan", { id, version: item.version, project: "PER" })).structuredContent,
    ).toMatchObject({ issue: { assignee: "Unassigned", status: "Todo" } });
    expect(
      (
        await request.post("/api/settings?workspace=personal", {
          headers,
          data: { ...settings, options: { ...settings.options, aiWrites: false } },
        })
      ).ok(),
    ).toBeTruthy();
    expect((await call("create_plan", { title: "Denied" })).isError).toBeTruthy();
  } finally {
    await request.post("/api/settings?workspace=personal", { headers, data: settings });
    await client.close();
  }
});

test("manual and generated docs, notes, issues and bugs share Home and have separate workspace views", async ({
  page,
  request,
}) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "kestrel-docs-")));
  const headers = { "x-kestrel": "local" };
  const workspace = "guides";
  const post = (route: string, data: object) =>
    request.post(`/api/${route}?workspace=${workspace}`, { headers, data });
  const git = (...args: string[]) =>
    execFileSync("git", [
      "-C",
      root,
      "-c",
      "user.name=Tester",
      "-c",
      "user.email=test@example.com",
      "-c",
      "commit.gpgsign=false",
      ...args,
    ]);
  try {
    git("init", "--quiet", "-b", "main");
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "src/main.ts"), "export function renderHome() {}");
    writeFileSync(join(root, ".env"), "NOT_FOR_DOCS=local");
    writeFileSync(
      join(root, "package.json"),
      JSON.stringify({ scripts: { test: "never run this" }, dependencies: { react: "1" } }),
    );
    symlinkSync(".env", join(root, "link.ts"));
    git("add", ".");
    git("commit", "-qm", "Fixture");
    writeFileSync(join(root, "src/main.ts"), "export function notCommitted() {}");
    expect((await post("workspaces", { name: "Guides", logo: null })).ok()).toBeTruthy();
    expect(
      (
        await post("projects", { name: "Library", key: "LIB", path: root, icon: "box", edit: false })
      ).ok(),
    ).toBeTruthy();
    expect((await post("create", { project: "LIB", title: "Implement outline" })).ok()).toBeTruthy();
    expect(
      (await post("create-plan", { project: "LIB", title: "Incorrect bookmarks", kind: "Bug" })).ok(),
    ).toBeTruthy();
    expect(
      (
        await request.post("/api/document-draft?workspace=personal", {
          headers,
          data: { project: "LIB" },
        })
      ).status(),
    ).toBe(404);
    await page.goto("/#/guides/home");
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    const dialog = page.locator("dialog[open]");
    await button("Documentation").click();
    await button("New item").click();
    await dialog.getByLabel("Document title").fill("How we write");
    await dialog.getByLabel("Document content").fill("## Style guide\n\nUse **short** sentences.");
    await button("Preview").click();
    await expect(dialog.locator(".prose strong")).toHaveText("short");
    await dialog.getByRole("button", { name: "Save document" }).click();
    await expect(page.getByText("How we write", { exact: true })).toBeVisible();
    await button("New item").click();
    await dialog.getByLabel("Document project").click();
    await page.getByRole("option", { name: "Library" }).click();
    await button("Generate from code").click();
    const preview = dialog.locator(".prose");
    await expect(preview).toContainText("renderHome");
    await expect(preview).toContainText("npm run test");
    await expect(preview).toContainText("react");
    await expect(preview).not.toContainText(/notCommitted|never run this|\.env|link\.ts/);
    await button("Write").click();
    await dialog.getByLabel("Document content").press("Control+End");
    await dialog.getByLabel("Document content").pressSequentially(" more");
    await button("Generate from code").click();
    await button("Cancel").click();
    await expect(dialog.getByLabel("Document content")).toHaveValue(/ more/);
    await dialog.getByRole("button", { name: "Save document" }).click();
    await expect(page.getByText("Library codebase guide", { exact: true })).toBeVisible();
    await page
      .locator("nav")
      .getByRole("button", { name: /^AI review/ })
      .click();
    await expect(page.locator(".home-row")).toHaveText([/Library codebase guide/]);
    await page.locator(".home-row").click();
    await expect(dialog).toContainText("Code generator");
    await dialog.getByRole("button", { name: "Mark reviewed" }).click();
    await expect(page.getByText("All caught up")).toBeVisible();
    await button("Notes").click();
    await button("New item").click();
    await dialog.getByLabel("Plan title").fill("Writing reminders");
    await dialog.getByRole("button", { name: "Save note" }).click();
    await expect(page.locator(".home-row")).toHaveCount(1);
    await button("Bugs").click();
    await expect(page.locator(".home-row")).toHaveText([/Incorrect bookmarks/]);
    await button("Home").click();
    await expect(page.locator(".home-row")).toHaveCount(5);
    await page.reload();
    await page.getByLabel("Search all items").fill("renderHome");
    await expect(page.locator(".home-row")).toHaveCount(1);
    await page.locator(".home-row").click();
    await expect(preview).toContainText("renderHome");
    await page.keyboard.press("Escape");
    await button("All issues").click();
    await expect(page.locator(".issue-title")).toHaveText(["Implement outline"]);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/#/guides/documentation");
    await expect(button("New item")).toBeVisible();
    await expect(
      await page.locator(".hub-scroll").evaluate((e) => e.scrollWidth <= e.clientWidth),
    ).toBeTruthy();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("each workspace collection supports all projects, a project breakdown and scoped creation", async ({
  page,
  request,
}) => {
  const headers = { "x-kestrel": "local" };
  const post = (path: string, data: object) =>
    request.post(`/api/${path}?workspace=collections`, { headers, data });
  expect((await post("workspaces", { name: "Collections", logo: null })).ok()).toBeTruthy();
  expect(
    (
      await post("projects", { name: "Sandbox", key: "SBOX", icon: "box", path: null, edit: false })
    ).ok(),
  ).toBeTruthy();
  for (const kind of planKinds) {
    expect((await post("create-plan", { title: `Shared ${kind}`, kind })).ok()).toBeTruthy();
    expect(
      (await post("create-plan", { title: `Scoped ${kind}`, kind, project: "SBOX" })).ok(),
    ).toBeTruthy();
  }
  await page.goto("/#/collections/home");
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  await expect(page.locator(".home-row")).toHaveCount(planKinds.length * 2);
  const dialog = page.locator("dialog[open]");
  for (const kind of planKinds) {
    const name = kind === "Documentation" || kind === "Research" ? kind : `${kind}s`;
    await page.locator("nav").getByRole("button", { name, exact: true }).click();
    await expect(page.locator(".home-row")).toHaveCount(2);
    await button("New item").click();
    await expect(dialog.getByRole("heading")).toHaveText(
      kind === "Documentation" ? "New document" : `New ${kind.toLowerCase()}`,
    );
    await page.keyboard.press("Escape");
    await button("By project").click();
    const box = page.getByRole("region", { name: "Sandbox", exact: true });
    await expect(box.locator(".home-row")).toHaveText([new RegExp(`Scoped ${kind}`)]);
    await expect(page.getByRole("region", { name: "No project" }).locator(".home-row")).toHaveText([
      new RegExp(`Shared ${kind}`),
    ]);
    await box.getByRole("button", { name: "Add to Sandbox" }).click();
    const field = dialog.getByLabel(kind === "Documentation" ? "Document project" : "Project", {
      exact: true,
    });
    await expect(field).toHaveText("Sandbox");
    await page.keyboard.press("Escape");
    await button("All").click();
    await button("Filter by project").click();
    await page.getByRole("option", { name: "Sandbox" }).click();
    await expect(page.locator(".home-row")).toHaveCount(1);
    await button("New item").click();
    await expect(field).toHaveText("Sandbox");
    await page.keyboard.press("Escape");
    await button("Filter by project").click();
    await page.getByRole("option", { name: "All projects" }).click();
    await expect(page.locator(".home-row")).toHaveCount(2);
  }
});

test("every new item editor switches types without losing shared or type-specific fields", async ({
  page,
}) => {
  await page.goto("/#/personal/documentation");
  await page.getByRole("button", { name: "New item", exact: true }).click();
  const modal = page.locator("dialog[open]");
  const types = modal.getByRole("group", { name: "Item type" });
  const choose = async (name: string) => types.getByRole("button", { name, exact: true }).click();
  await expect(types.getByRole("button")).toHaveCount(8);
  await expect(types.getByRole("button", { name: "Document" })).toHaveAttribute("aria-pressed", "true");
  await modal.getByLabel("Document title").fill("Follow-up");
  await modal.getByLabel("Document content").fill("Keep the text as **Markdown**.");
  await choose("Feature");
  await expect(modal.getByLabel("Plan title")).toHaveValue("Follow-up");
  await modal.getByLabel("Acceptance criteria").fill("Opening the page works");
  await choose("Issue");
  await expect(modal.getByLabel("Issue title")).toHaveValue("Follow-up");
  await expect(modal.getByLabel("Description")).toHaveValue("Keep the text as **Markdown**.");
  await modal.getByLabel("Due date").fill("2027-01-30");
  await modal.getByPlaceholder("Separate labels with commas").fill("Test, Due");
  await modal.getByLabel("Issue title").fill("Follow-up v2");
  await choose("Document");
  await expect(modal.getByLabel("Document title")).toHaveValue("Follow-up v2");
  await choose("Task");
  await expect(modal.getByLabel("Acceptance criteria")).toHaveValue("Opening the page works");
  await choose("Issue");
  await expect(modal.getByLabel("Due date")).toHaveValue("2027-01-30");
  await expect(modal.getByPlaceholder("Separate labels with commas")).toHaveValue("Test, Due");
  await expect(modal).toHaveCSS("width", "930px");
  await page.setViewportSize({ width: 390, height: 844 });
  for (const type of ["Feature", "Document", "Issue"]) {
    await choose(type);
    await expect(types.getByRole("button")).toHaveCount(8);
    expect(
      await modal.locator(".modal-body").evaluate((el) => el.scrollWidth <= el.clientWidth),
    ).toBeTruthy();
  }
  await page.keyboard.press("Escape");
  await modal.getByRole("button", { name: "Discard", exact: true }).click();
});

test("My work, AI queue, AI review and archive include every kind with scoped restoration", async ({
  page,
  request,
}) => {
  const headers = { "x-kestrel": "local" };
  const workspace = "work-inbox";
  async function post(route: string, data: object) {
    const response = await request.post(`/api/${route}?workspace=${workspace}`, { headers, data });
    expect(response.ok()).toBeTruthy();
    return response.json();
  }
  await post("workspaces", { name: "Work inbox", logo: null });
  const project = "WOR";
  await post("projects", { name: "Design", key: "DSGN", icon: "box", path: null, edit: false });
  await post("create", { title: "Personal issue", project, assignee: "Me" });
  await post("create", { title: "AI change", project, assignee: "AI", status: "In review" });
  await post("create", { title: "Queued issue", project, assignee: "AI", status: "Todo" });
  const done = await post("create", { title: "Finished issue", project, status: "Done" });
  await post("update", { key: done.key, version: done.version, changes: { archived: true } });
  for (const kind of planKinds) {
    await post("create-plan", { title: `Owned ${kind}`, kind, project });
    await post("create-plan", { title: `Queued ${kind}`, kind, assignee: "AI", project });
    const plan = await post("create-plan", { title: `Archived ${kind}`, kind, project });
    await post("update-plan", { id: plan.id, version: plan.version, changes: { archived: true } });
  }
  await post("create-plan", { title: "Design notes", kind: "Note", project: "DSGN" });
  await post("create", { title: "Design issue", project: "DSGN" });
  await post("project-action", { key: "DSGN", action: "archive" });
  const config = (await (await request.get(`/api/config?workspace=${workspace}`)).json()).mcpServers
    .kestrel;
  const client = new Client({ name: "planner", version: "1" });
  try {
    await client.connect(new StdioClientTransport(config));
    await client.callTool({ name: "list_workspaces", arguments: {} });
    for (const kind of planKinds) {
      const result = await client.callTool({
        name: "create_plan",
        arguments: { workspace, title: `Review ${kind}`, kind, assignee: "AI" },
      });
      expect(result.isError).toBeFalsy();
    }
  } finally {
    await client.close();
  }
  await page.goto(`/#/${workspace}/mine`);
  const rows = page.locator(".home-row");
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const nav = (name: string) =>
    page.locator("nav").getByRole("button", { name: new RegExp(`^${name}`) });
  await expect(nav("My work")).toBeVisible();
  await expect(rows).toHaveCount(8);
  await expect(rows.filter({ hasText: "Personal issue" })).toHaveCount(1);
  await nav("AI queue").click();
  await expect(rows).toHaveCount(16);
  await expect(nav("AI queue").locator(".badge")).toHaveText("16");
  await button("By project").click();
  await expect(page.getByRole("region", { name: "No project" }).locator(".home-row")).toHaveCount(7);
  await button("New item").click();
  const dialog = page.locator("dialog[open]");
  await expect(dialog.getByLabel("Assignee", { exact: true })).toHaveText("AI");
  await page.keyboard.press("Escape");
  await nav("AI review").click();
  await expect(rows).toHaveCount(8);
  await expect(nav("AI review").locator(".badge")).toHaveText("8");
  for (const title of ["Review Note", "Review Documentation"]) {
    await rows.filter({ hasText: title }).click();
    await expect(dialog).toContainText("AI · planner");
    await dialog.getByRole("button", { name: "Mark reviewed" }).click();
    await expect(rows.filter({ hasText: title })).toHaveCount(0);
    await expect(page).toHaveURL(/\/reviews$/);
  }
  await page.reload();
  await expect(rows).toHaveCount(6);
  await nav("My work").click();
  await expect(rows).toHaveCount(10);
  await nav("Archive").click();
  await expect(rows).toHaveCount(8);
  await expect(rows.filter({ hasText: "Finished issue" })).toHaveCount(1);
  await button("Restore Archived Note").click();
  await expect(rows).toHaveCount(7);
  await page.getByLabel("Search all items").fill("Design notes");
  await expect(page.getByText("Design notes", { exact: true })).toBeVisible();
  await button("Clear search").click();
  await page.locator(".archive-project summary").click();
  await expect(page.getByText("Design issue", { exact: true })).toBeVisible();
  await page.locator(".archive-project").getByRole("button", { name: "Restore", exact: true }).click();
  await dialog.getByRole("button", { name: "Restore project" }).click();
  await expect(page.locator(".archive-project")).toHaveCount(0);
  await nav("My work").click();
  await expect(rows.filter({ hasText: "Design notes" })).toHaveCount(1);
  await expect(rows.filter({ hasText: "Archived Note" })).toHaveCount(1);
});
