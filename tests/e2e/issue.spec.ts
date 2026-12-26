import { expect, type Page, test } from "@playwright/test";
import type { Event, Issue, Session, State } from "../../src/shared/model";

async function setup(page: Page, changes: Partial<Issue> = {}) {
  const state: State = await (await page.request.get("/api/state?workspace=personal")).json();
  const project = state.projects[0];
  project.path = "/fake/project";
  state.options.t3Enabled = true;
  const time = "2026-06-01T00:00:00Z";
  const issue: Issue = {
    key: "PER-903",
    project: project.key,
    title: "Keep keyboard focus on refresh",
    description: "Check **keyboard navigation** and small screens.",
    priority: "High",
    labels: ["Bug"],
    status: "Todo",
    assignee: "Unassigned",
    comments: 10,
    version: 3,
    created: time,
    updated: time,
    archived: false,
    example: false,
    agent: null,
    due: null,
    parent: null,
    blockedBy: null,
    source: null,
    ...changes,
  };
  const events: Event[] = Array.from({ length: 10 }, (_, index) => ({
    key: issue.key,
    id: index + 1,
    kind: "comment",
    actor: index === 9 ? "AI · Test" : "You",
    body: index === 2 ? `${"x".repeat(4000)}omitted` : `Comment ${index}`,
    time,
  }));
  state.issues = [issue];
  const session: Session = {
    model: "codex/gpt-6.3-astra",
    key: issue.key,
    thread: "mcp:test",
    branch: "kestrel/per-903-ef987654",
    started: time,
    status: "Waiting for input",
    link: "https://app.t3.codes/threads/test",
  };
  const calls: unknown[] = [];
  await page.route("**/api/state?*", (route) => route.fulfill({ json: state }));
  await page.route("**/api/issue?*", (route) => route.fulfill({ json: { issue, events } }));
  await page.route("**/api/session?*", (route) =>
    route.fulfill({
      contentType: "application/json",
      body: JSON.stringify(
        issue.sessionStatus
          ? {
              ...session,
              status: issue.sessionStatus,
              reply: route.request().method() === "POST" ? "Keep the **current selection**?" : undefined,
            }
          : null,
      ),
    }),
  );
  await page.route("**/api/resolve?*", (route) => {
    calls.push(route.request().postDataJSON());
    Object.assign(issue, { sessionStatus: session.status, status: "In progress", assignee: "AI" });
    return route.fulfill({ json: session });
  });
  const open = () => page.goto(`/#/personal/issues/${issue.key}`);
  return { issue, state, open, calls, session };
}

test("AI launch previews the bounded handoff, then opens the linked session and its question", async ({
  page,
}) => {
  const { issue, open, calls, session } = await setup(page);
  await open();
  const agent = page.getByRole("region", { name: "AI workflow" });
  await agent.getByRole("button", { name: "Resolve with AI" }).click();
  await agent.getByText("Preview context · 8 recent comments").click();
  await expect(agent).toContainText(issue.description);
  await expect(agent).toContainText("Comment 9");
  await expect(agent).not.toContainText("Comment 1");
  await expect(agent).not.toContainText("omitted");
  await agent.getByRole("button", { name: "Cancel" }).click();
  expect(calls).toEqual([]);
  await agent.getByRole("button", { name: "Resolve with AI" }).click();
  await agent.getByRole("button", { name: "Start T3 session" }).click();
  await expect(agent.getByRole("link", { name: "Open in T3" })).toHaveAttribute(
    "href",
    session.link ?? "",
  );
  await expect(agent).toContainText("Waiting for input");
  await expect(agent.locator(".agent-reply .prose strong")).toHaveText("current selection");
  await expect(page.locator(".branch-line")).toContainText(session.branch);
  await expect(page.locator(".comment-hint")).toContainText("Comments stay on this issue");
  await expect(agent.getByRole("button", { name: "Resolve with AI" })).toHaveCount(0);
  expect(calls).toEqual([{ key: issue.key, version: issue.version }]);
});

test("blocked work opens its dependency and never offers a second launch", async ({ page }) => {
  const { issue, state, open, calls } = await setup(page, {
    blockedBy: "PER-902",
    assignee: "AI",
    jobStatus: "Queued",
  });
  state.issues.push({
    ...issue,
    key: "PER-902",
    title: "Prerequisite",
    blockedBy: null,
    jobStatus: null,
  });
  await open();
  const agent = page.getByRole("region", { name: "AI workflow" });
  await expect(agent).toContainText("Blocked");
  await expect(agent.getByText("Resolve with AI")).toHaveCount(0);
  await agent.getByRole("button", { name: "Open PER-902" }).click();
  await expect(page.locator(".drawer h1")).toHaveText("Prerequisite");
  expect(calls).toHaveLength(0);
});

test("narrow issues distinguish MCP work from T3 and filter the activity log", async ({ page }) => {
  const { open, calls } = await setup(page, {
    assignee: "AI",
    status: "In progress",
    agent: "AI · Test",
  });
  await page.setViewportSize({ width: 360, height: 740 });
  await open();
  const agent = page.getByRole("region", { name: "AI workflow" });
  await expect(agent).toContainText("Claimed via MCP");
  await expect(agent.getByText("Resolve with AI")).toHaveCount(0);
  await expect(page.getByLabel("Comment", { exact: true })).toBeInViewport();
  const activity = page.getByRole("region", { name: "Issue activity" });
  await activity.getByRole("button", { name: "AI", exact: true }).click();
  await expect(activity.locator(".event")).toHaveCount(1);
  await expect(activity).toContainText("Comment 9");
  await activity.getByRole("button", { name: "Comments" }).click();
  await expect(activity.locator(".event")).toHaveCount(10);
  expect(
    await page.locator(".drawer .modal-body").evaluate((el) => el.scrollWidth <= el.clientWidth),
  ).toBe(true);
  await page.keyboard.press("Escape");
  await expect(page.locator(".drawer")).toHaveCount(0);
  await expect(page.locator(".issue-title .agent-status")).toHaveText("MCP claimed");
  expect(calls).toHaveLength(0);
});

test("refresh recovers from a T3 error and keeps a long report readable", async ({ page }) => {
  const { open, session, calls } = await setup(page, {
    status: "In progress",
    assignee: "AI",
    sessionStatus: "running",
  });
  let offline = true;
  await page.route("**/api/session?*", (route) => {
    if (route.request().method() === "GET")
      return route.fulfill({ json: { ...session, status: "running" } });
    if (offline) return route.fulfill({ status: 503, json: { error: "Cannot reach T3" } });
    return route.fulfill({
      json: {
        ...session,
        status: "completed",
        reply: `Changes\n\n${"Details. ".repeat(80)}\n\n**Tests passed**`,
      },
    });
  });
  await open();
  const agent = page.getByRole("region", { name: "AI workflow" });
  await expect(agent.getByRole("alert")).toHaveText("Cannot reach T3");
  offline = false;
  await agent.getByRole("button", { name: "Refresh session" }).click();
  await expect(agent.getByRole("alert")).toHaveCount(0);
  await expect(agent).toContainText("Agent report");
  await expect(agent).not.toContainText("Tests passed");
  await agent.getByRole("button", { name: "Show full reply" }).click();
  await expect(agent.locator(".prose strong")).toHaveText("Tests passed");
  expect(calls).toHaveLength(0);
});

test("editing a due date and priority uses the latest version and keeps the comment draft", async ({
  page,
}) => {
  const { open, issue } = await setup(page);
  const writes: unknown[] = [];
  await page.route("**/api/update?*", (route) => {
    const update = route.request().postDataJSON();
    writes.push(update);
    Object.assign(issue, update.changes, { version: issue.version + 1 });
    return route.fulfill({ json: issue });
  });
  await open();
  const dialog = page.getByRole("dialog");
  const input = dialog.getByLabel("Comment", { exact: true });
  await input.fill("Note for the reviewer");
  const due = dialog.getByLabel("Due date", { exact: true });
  await due.fill("2027-03-05");
  await due.blur();
  await expect(dialog.getByText("5 Mar 2027")).toBeVisible();
  await dialog.getByLabel("Priority", { exact: true }).click();
  await page.getByRole("option", { name: "Low" }).click();
  await expect(dialog.getByLabel("Priority", { exact: true })).toHaveText("Low");
  const model = dialog.getByLabel("Model", { exact: true });
  await model.click();
  await page.getByRole("option", { name: "Claude Code · claude-sonnet-5-6", exact: true }).click();
  await expect(model).toHaveText("claude-sonnet-5-6");
  await expect(input).toHaveValue("Note for the reviewer");
  expect(writes).toEqual([
    { key: issue.key, version: 3, changes: { due: "2027-03-05" } },
    { key: issue.key, version: 4, changes: { priority: "Low" } },
    { key: issue.key, version: 5, changes: { modelOverride: "claudeAgent/claude-sonnet-5-6" } },
  ]);
});
