import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { build } from "vite";
import type { Repository, State, Worktree } from "../../src/shared/model";

const head = "7f4a22e1".repeat(5);
const feature = "6c8d2ae0".repeat(5);

// Exercise the alternate bundle without replacing the standard app served to the other tests.
let preview: string;
test.beforeAll(async () => {
  preview = mkdtempSync(join(tmpdir(), "kestrel-git-preview-"));
  await build({ mode: "git-preview", build: { outDir: preview }, logLevel: "error" });
});
test.afterAll(() => {
  if (preview) rmSync(preview, { recursive: true, force: true });
});

test("Standard builds retain the existing Git view", async ({ page }) => {
  await page.goto("/#/team/git");
  await expect(page.getByRole("button", { name: "Ref type" })).toBeVisible();
  await expect(page.locator(".git-view")).toHaveCount(0);
});

async function sample(page: Page, count = 3) {
  await page.route("/", (route) => route.fulfill({ path: join(preview, "index.html") }));
  await page.route("**/assets/*", (route) =>
    route.fulfill({ path: join(preview, "assets", basename(new URL(route.request().url()).pathname)) }),
  );
  const now = Date.now();
  const base = { project: "KES", id: feature, keys: ["KES-2"], date: new Date(now).toISOString() };
  const git: Repository[] = [
    {
      project: "KES",
      branch: "main",
      dirty: 0,
      refs: [
        {
          ...base,
          type: "branch",
          title: "main",
          id: head,
          keys: [],
          author: "",
          date: new Date(now - 86400000).toISOString(),
        },
        { ...base, type: "commit", title: "Group worktrees by commit", author: "Sam Taylor" },
      ],
    },
    {
      project: "WEB",
      branch: "nav",
      dirty: 2,
      refs: [
        {
          ...base,
          project: "WEB",
          type: "commit",
          title: "Update navigation",
          id: "a".repeat(40),
          author: "Casey",
          keys: [],
          date: new Date(now - 2 * 86400000).toISOString(),
        },
      ],
    },
  ];
  const trees: Worktree[] = Array.from({ length: count }, (_, index) => ({
    project: "KES",
    branch: ["main", "design", "release"][index] ?? `build/${index}`,
    head: index === 0 ? head : feature,
    path: index === 2 ? "/test/main-copy" : `/test/checkout-${index}`,
    bytes: index === 2 ? null : 1024 * 1024 * (10 - index),
    activity: now - (index === 1 ? 31 : 4) * 86400000,
    protection: ["Main worktree", "", "Locked"][index] ?? "",
    identity: String(index),
  }));
  await page.route("**/api/state?*", async (route) => {
    const state: State = await (await route.fetch()).json();
    state.projects = [
      { key: "KES", name: "Kestrel", icon: "kestrel", path: "/test/checkout-0" },
      { key: "WEB", name: "Website", icon: "globe", path: "/test/web" },
    ];
    await route.fulfill({ json: state });
  });
  await page.route("**/api/git?*", (route) => route.fulfill({ json: git }));
  await page.route("**/api/worktrees?*", (route) => {
    const key = new URL(route.request().url()).searchParams.get("project");
    return route.fulfill({
      json: key === "KES" ? trees : [{ ...trees[0], project: "WEB", branch: "nav", path: "/test/web" }],
    });
  });
  await page.goto("/#/team/git");
}

test("Activity combines recent refs, filters the timeline and navigates to a checkout and back", async ({
  page,
}) => {
  await sample(page);
  const entries = page.locator(".git-entry");
  await expect(entries).toHaveCount(3);
  await expect(entries.first()).toContainText("Group worktrees");
  await expect(entries.last()).toContainText("Update navigation");
  const filters = page.getByRole("group", { name: "Ref type" });
  await filters.getByText("Linked").click();
  await expect(entries).toHaveCount(1);
  await expect(entries.first()).toContainText("KES-2");
  await filters.getByText("Branches").click();
  await expect(entries).toHaveCount(1);
  await expect(entries.first()).toContainText("Current");
  await entries.first().getByRole("button", { name: "main", exact: true }).click();
  await page.getByText("Find on map").click();
  await expect(page.locator(".worktree-row")).toHaveCount(1);
  await expect(page.locator(".worktree-row")).toContainText("Main worktree");
  await page.getByRole("button", { name: "Activity", exact: true }).click();
  await page.getByRole("button", { name: "Repository", exact: true }).click();
  await page.getByRole("option", { name: "All repositories" }).click();
  await page.getByRole("button", { name: "Clear filters" }).click();
  await page.getByRole("group", { name: "Filter by commit date" }).getByRole("button").last().click();
  await expect(entries).toHaveCount(1);
  await expect(entries.first()).toContainText("Group worktrees");
  await page.getByRole("button", { name: "Clear filters" }).click();
  await page.getByLabel("Search Git").fill("CASEY");
  await expect(entries).toHaveCount(1);
  await expect(entries.first()).toContainText("Website");
  await page.getByLabel("Search Git").fill("nothing here");
  await expect(page.getByText("No matching branches or commits")).toBeVisible();
  await page.getByLabel("Search Git").press("Escape");
  await entries.first().getByText("Group worktrees by commit").click();
  await page.getByText("Find on map").click();
  await expect(page.locator(".worktree-row")).toHaveCount(2);
  await expect(page.getByRole("group", { name: "HEAD commit" })).toHaveCount(1);
  await page.getByRole("button", { name: "View commit", exact: true }).click();
  await expect(page.getByLabel("Search Git")).toHaveValue(feature);
  await expect(entries).toHaveCount(1);
  await page.getByText("View worktree map").click();
  await page.getByRole("button", { name: "Repository", exact: true }).click();
  await page.getByRole("option", { name: "Website" }).click();
  await expect(page.locator(".worktree-row")).toHaveText(/nav/);
});

test("Map keeps checkouts connected through drag, pan, zoom, filtering and refresh failures", async ({
  page,
}) => {
  await sample(page);
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  await button("Worktrees").click();
  const cards = page.getByRole("group", { name: "Worktree", exact: true });
  await expect(cards).toHaveCount(3);
  await expect(cards.last()).toBeInViewport({ ratio: 0.99 });
  await expect(page.getByRole("group", { name: "HEAD commit" })).toHaveCount(2);
  await expect(page.getByText("Commit outside loaded history")).toBeVisible();
  await expect(page.getByText("19 MiB")).toBeVisible();
  const wires = page.locator(".tree-wires path");
  await expect(wires).toHaveCount(6);
  const first = wires.first();
  const path = await first.getAttribute("d");
  const original = await cards.first().boundingBox();
  if (!original) throw Error("Worktree missing");
  await page.mouse.move(original.x + 40, original.y + 15);
  await page.mouse.down();
  await page.mouse.move(original.x + 70, original.y + 42, { steps: 5 });
  await page.mouse.up();
  await expect(first).not.toHaveAttribute("d", path ?? "");
  await button("Auto-arrange").click();
  await expect(first).toHaveAttribute("d", path ?? "");
  const plane = page.locator(".tree-plane");
  const start = await plane.getAttribute("style");
  await page.getByRole("application", { name: "Worktree map" }).press("ArrowDown");
  await expect(plane).not.toHaveAttribute("style", start ?? "");
  await button("Zoom in").click();
  await button("Reset zoom").click();
  await expect(button("Reset zoom")).toHaveText("100%");
  await button("Fit map").click();
  await button("Expand map").click();
  await cards.first().getByText("View details").click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("/test/checkout-0");
  await expect(dialog.getByRole("button", { name: "Remove" })).toBeDisabled();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await button("Exit expanded map").click();
  await button("1 to review").click();
  await expect(cards).toHaveCount(1);
  await expect(cards).toContainText("design");
  await button("List").click();
  await expect(page.locator(".tree-list")).toContainText("/test/checkout-1");
  await page.getByLabel("Search worktrees").fill("release");
  await page.getByText("Clear filters").click();
  await button("Worktree status").click();
  await page.getByRole("option", { name: "Protected" }).click();
  await expect(page.locator(".worktree-row")).toHaveCount(2);
  await expect(page.locator(".worktree-row").last()).toContainText("Unknown");
  await button("Worktree status").click();
  await page.getByRole("option", { name: "All states" }).click();
  await page.route("**/api/worktrees?*", (route) =>
    route.fulfill({ status: 500, json: { error: "Scan failed" } }),
  );
  await button("Refresh").click();
  await expect(page.getByRole("alert")).toContainText("last successful scan");
  await expect(
    page.locator(".worktree-row").filter({ hasText: "design" }).getByRole("button", { name: "Remove" }),
  ).toBeDisabled();
});

test("A tall map can be navigated and switches to a stacked diagram on phones", async ({ page }) => {
  await sample(page, 8);
  await page.getByRole("button", { name: "Worktrees", exact: true }).click();
  const last = page.locator(".worktree-row").filter({ hasText: "build/7" });
  await expect(last).not.toBeInViewport();
  const overview = page.getByLabel("Navigate map overview");
  const repository = page.getByRole("group", { name: "Repository", exact: true });
  const box = await repository.boundingBox();
  const mini = await overview.boundingBox();
  if (!box || !mini) throw Error("Map overview missing");
  expect(box.y + box.height).toBeLessThan(mini.y);
  await overview.click({ position: { x: 45, y: 115 } });
  await expect(last).toBeInViewport();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByLabel("Search worktrees").fill("design");
  await expect(page.locator(".worktree-row")).toHaveCount(1);
  await page.getByRole("button", { name: "Fit map" }).click();
  await expect(page.getByRole("group", { name: "HEAD commit" })).toBeInViewport({ ratio: 0.98 });
  await expect(page.getByRole("group", { name: "Repository", exact: true })).toBeInViewport({
    ratio: 0.98,
  });
  await page.setViewportSize({ width: 320, height: 680 });
  for (const name of ["Map", "List"]) {
    await expect(page.getByRole("button", { name, exact: true }).locator("svg")).toBeVisible();
  }
  expect(await page.locator(".git-view").evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
  await page.getByRole("button", { name: "Fit map" }).click();
  await page.getByText("View details").click();
  await expect(page.getByRole("dialog")).toContainText(feature);
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Activity", exact: true }).click();
  await page.getByRole("button", { name: "Repository overview" }).click();
  await expect(page.getByText("Commit activity")).toBeVisible();
  expect(await page.locator(".git-view").evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
});
