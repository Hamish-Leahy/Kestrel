import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";

test("Git activity lets a user inspect, cancel and confirm worktree removal", async ({
  page,
  request,
}) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "kestrel-trees-")));
  try {
    const root = join(dir, "main");
    const linked = join(dir, "linked");
    mkdirSync(root);
    const git = (...args: string[]) =>
      execFileSync("git", [
        "-C",
        root,
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "-c",
        "commit.gpgsign=false",
        ...args,
      ]);
    git("init", "-qb", "main");
    git("commit", "-qm", "Initial", "--allow-empty");
    git("worktree", "add", "-qb", "feature", linked);
    const response = await request.post("/api/projects?workspace=team", {
      headers: { "x-kestrel": "local" },
      data: { edit: false, name: "Trees", key: "TREE", path: root, icon: "code" },
    });
    expect(response.ok()).toBeTruthy();
    await page.clock.setFixedTime(Date.now() + 31 * 86400000);
    await page.goto("/#/team/git");
    await page.getByRole("button", { name: "Worktrees", exact: true }).click();
    const rows = page.locator(".worktree-row");
    await expect(rows.filter({ hasText: "feature" })).toContainText("Possibly abandoned");
    await expect(
      rows.filter({ hasText: "Main worktree" }).getByRole("button", { name: "Remove" }),
    ).toBeDisabled();
    const remove = rows.filter({ hasText: "feature" }).getByRole("button", { name: "Remove" });
    await remove.click();
    await page.getByRole("button", { name: "Cancel" }).click();
    expect(existsSync(linked)).toBe(true);
    await remove.click();
    await page.getByRole("button", { name: "Remove worktree", exact: true }).click();
    await expect(rows).toHaveCount(1);
    expect(existsSync(linked)).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
