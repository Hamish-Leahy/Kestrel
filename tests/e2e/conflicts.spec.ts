import { expect, test } from "@playwright/test";

test("a conflicted review links related PRs, resumes T3 and restores review only after completion", async ({
  page,
  request,
}) => {
  const state = await (await request.get("/api/state?workspace=team")).json();
  const issue = state.issues[0];
  const { key, version } = issue;
  const pin = {
    repo: "example/project",
    branch: `kestrel/${key.toLowerCase()}-a1b2c3d4`,
    head: "a".repeat(40),
    tree: "b".repeat(40),
    base: "c".repeat(40),
  };
  const main = "d".repeat(40);
  const peers = [{ key: "KES-999", number: 43, version: 3, head: "e".repeat(40) }];
  let stage = "conflict";
  let attempts = 0;
  let published = false;
  const item = () => ({
    ...issue,
    archived: false,
    example: false,
    assignee: "AI",
    reviewer: "Reviewer",
    version: version + (stage === "running" ? 1 : stage === "resolved" ? 2 : 0),
    sessionStatus: stage === "running" ? "running" : "completed",
    status: stage === "running" ? "In progress" : "In review",
    prStatus: stage === "running" ? "Resolving" : "Needs attention",
    prMessage:
      stage === "conflict" ? "Resolve merge conflicts on the issue branch, then review again." : "",
    prNumber: 42,
    prRepo: pin.repo,
  });
  await page.route("**/api/state?*", (route) => route.fulfill({ json: { ...state, issues: [item()] } }));
  await page.route("**/api/session?*", (route) =>
    route.fulfill({
      json: {
        key,
        branch: pin.branch,
        status: item().sessionStatus,
        link: "https://app.t3.codes/threads/test",
      },
    }),
  );
  await page.route("**/api/review-preview?*", (route) =>
    route.fulfill({
      json: {
        ...pin,
        title: "PR",
        body: "Tests",
        files: ["README.md"],
        stats: "1 file changed",
        conflict:
          stage === "resolved"
            ? undefined
            : {
                main,
                peers,
                files: ["README.md"],
                partial: false,
                pulls: [
                  { number: 40, state: "MERGED", title: "Update setup", files: ["README.md"] },
                  { number: 43, state: "OPEN", title: "Add notes", files: ["notes.txt"] },
                ],
              },
      },
    }),
  );
  await page.route("**/api/review?*", (route) => {
    published = true;
    return route.abort();
  });
  await page.route("**/api/deconflict?*", async (route) => {
    expect(route.request().postDataJSON()).toEqual({ key, version, ...pin, number: 42, main, peers });
    if (++attempts === 1) return route.fulfill({ status: 409, json: { error: "T3 unavailable" } });
    stage = "running";
    return route.fulfill({ json: item() });
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`/#/team/reviews/${key}`);
  const panel = page.getByRole("region", { name: "Pull request" });
  await expect(panel.getByText("Conflicting PRs merged into main")).toBeVisible();
  await expect(panel.getByText("Conflicting open PRs")).toBeVisible();
  await expect(panel.getByRole("link", { name: "#40 Update setup" })).toHaveAttribute(
    "href",
    "https://github.com/example/project/pull/40",
  );
  await expect(panel.getByRole("link", { name: "#43 Add notes" })).toHaveAttribute(
    "href",
    "https://github.com/example/project/pull/43",
  );
  await expect(panel.getByText("notes.txt")).toBeVisible();
  await expect(panel).toContainText(`${key}, KES-999 will move to In progress together`);
  await expect(panel.getByText("Mark reviewed")).toHaveCount(0);
  const button = panel.getByRole("button", { name: "Deconflict with AI" });
  await button.click();
  await expect(panel.getByRole("alert")).toHaveText("T3 unavailable");
  await button.click();
  await expect(panel.getByText("Resolving conflicts", { exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: "Open in T3" })).toBeVisible();
  await expect(button).toHaveCount(0);
  await expect(panel.getByText("Mark reviewed")).toHaveCount(0);
  stage = "resolved";
  await page.reload();
  await expect(panel.getByText("Mark reviewed")).toBeVisible();
  await expect(button).toHaveCount(0);
  expect(published).toBe(false);
});
