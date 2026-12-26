import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { expect, test } from "@playwright/test";
import { openVault } from "../../src/server/vault";
import type { SetupState } from "../../src/shared/model";

const password = "fixture’s passphrase 🔒";
const name = "Alex Demo";
async function launch(root: string) {
  const app = process.env.KESTREL_TEST_APP;
  const node = app ? join(app, "Contents/MacOS/node") : process.execPath;
  const entry = app ? join(app, "Contents/Resources/server.mjs") : resolve("dist/server.mjs");
  const child = spawn(node, [entry, "--desktop"], {
    env: { HOME: root, KESTREL_HOME: join(root, "Kestrel Desktop"), PATH: "/usr/bin:/bin" },
    stdio: ["pipe", "pipe", "inherit"],
  });
  const output = createInterface({ input: child.stdout });
  const { value: url } = await output[Symbol.asyncIterator]().next();
  if (!url) throw new Error("Desktop backend stopped during launch");
  const [origin, token] = url.split("#desktop=");
  const api = (path: string, body?: object) =>
    fetch(`${origin}api/${path}?workspace=personal`, {
      headers: { "x-kestrel-session": token, "x-kestrel": "local", "content-type": "application/json" },
      method: body ? "POST" : "GET",
      body: JSON.stringify(body),
    });
  return {
    url,
    origin,
    api,
    async stop() {
      if (child.exitCode !== null) return;
      child.stdin.end();
      await once(child, "exit");
      expect(child.exitCode).toBe(0);
    },
  };
}

test("desktop setup, client access, encrypted backup and unlock across launches", async ({ page }) => {
  test.setTimeout(35000);
  const root = mkdtempSync(join(tmpdir(), "kestrel desktop "));
  let app = await launch(root);
  const client = new Client({ name: "Local test client", version: "1" });
  try {
    const db = join(root, "Kestrel Desktop/kestrel.sqlite");
    expect((await fetch(`${app.origin}api/setup`)).status).toBe(403);
    expect((await app.api("state")).status).toBe(423);
    expect((await app.api("setup", { action: "create", password: "short" })).status).toBe(400);
    await page.goto(app.url);
    await expect(page.getByRole("heading", { name: "Welcome to Kestrel" })).toBeVisible();
    expect(page.url()).toBe(app.origin);
    await page.getByLabel("Include example issues").check();
    await page.getByText("Continue", { exact: true }).click();
    await page.getByLabel("Database password").fill(password);
    await page.getByLabel("Confirm password").fill("mismatch");
    await page.getByText("Create database").click();
    await expect(page.getByRole("alert")).toContainText("don’t match");
    expect(existsSync(db)).toBe(false);
    await page.getByLabel("Confirm password").fill(password);
    await page.getByText("Create database").click();
    const access = page.getByLabel("Allow local MCP access");
    await expect(access).not.toBeChecked();
    expect((await app.api("state")).status).toBe(423);
    expect((await app.api("setup", { action: "install", client: "claude" })).status).toBe(403);
    await access.click();
    await expect(access).toBeChecked();
    await page.getByText("Add to Claude", { exact: true }).click();
    await expect(page.getByText("Configuration saved")).toBeVisible();
    const setup: SetupState = await (await app.api("setup")).json();
    const config = JSON.parse(
      readFileSync(join(root, "Library/Application Support/Claude/claude_desktop_config.json"), "utf8"),
    ).mcpServers.kestrel;
    expect(config).toEqual(setup.config);
    expect(JSON.stringify(config)).not.toContain(password);
    await page.getByText("Gemini CLI", { exact: true }).click();
    await page.getByText("Add to Gemini", { exact: true }).click();
    await expect(page.getByText("Configuration saved")).toBeVisible();
    expect(
      JSON.parse(readFileSync(join(root, ".gemini/settings.json"), "utf8")).mcpServers.kestrel,
    ).toEqual(config);
    await page.getByText("ChatGPT", { exact: true }).click();
    await page.getByText("Register plugin", { exact: true }).click();
    await expect(page.getByText("Configuration saved")).toBeVisible();
    expect(
      JSON.parse(readFileSync(join(root, ".codex/plugins/kestrel/.mcp.json"), "utf8")).mcpServers
        .kestrel,
    ).toEqual(config);
    await page.getByText("T3 Code", { exact: true }).click();
    await expect(page.getByText("Copy T3 request")).toBeVisible();
    await client.connect(new StdioClientTransport(config));
    const workspaces = await client.callTool({ name: "list_workspaces", arguments: {} });
    expect(workspaces.structuredContent).toEqual({
      workspaces: [
        {
          id: "personal",
          name: "Personal",
          projects: [expect.objectContaining({ key: "PER", name: "Personal" })],
        },
      ],
    });
    const write = await client.callTool({
      name: "create_issue",
      arguments: { workspace: "personal", project: "PER", title: "Denied" },
    });
    expect(write.isError).toBe(true);
    await expect(page.getByRole("status")).toContainText("Local test client");
    await page.getByText("Continue", { exact: true }).click();
    await page.getByLabel("Display name").fill("   ");
    await page.getByRole("button", { name: "Launch Kestrel" }).click();
    await expect(page.getByRole("alert")).toBeVisible();
    await page.getByLabel("Display name").fill(name);
    await page.getByRole("button", { name: "Launch Kestrel" }).click();
    await expect(page.getByLabel(`Edit profile for ${name}`)).toBeVisible();
    expect((await (await app.api("state")).json()).issues.length).toBeGreaterThan(0);
    await page.getByRole("button", { name: /MCP server/ }).click();
    await expect(access).toBeChecked();
    await access.click();
    await expect(access).not.toBeChecked();
    await expect.poll(() => client.transport === undefined).toBe(true);
    expect((await app.api("setup", { action: "finish", name: "Replacement" })).status).toBe(409);
    const created = await app.api("create", { project: "PER", title: "Private test issue" });
    expect(created.ok).toBe(true);
    const { path } = await (await app.api("backup", {})).json();
    await app.stop();
    for (const file of [db, path]) {
      const bytes = readFileSync(file);
      for (const text of [name, "Private test issue", password, "SQLite format 3"])
        expect(bytes.includes(text)).toBe(false);
    }
    const snapshot = openVault(path, password, false);
    try {
      expect(snapshot.prepare("SELECT name FROM settings").get()?.name).toBe(name);
      expect(
        snapshot.prepare("SELECT title FROM issues WHERE title=?").get("Private test issue"),
      ).toBeTruthy();
    } finally {
      snapshot.close();
    }
    app = await launch(root);
    await page.goto(app.url);
    await expect(page.getByRole("heading", { name: "Welcome back" })).toBeVisible();
    expect((await app.api("setup", { action: "create", password })).status).toBe(409);
    await page.getByLabel("Database password").fill("wrong test password");
    await page.getByRole("button", { name: "Unlock Kestrel" }).click();
    await expect(page.getByRole("alert")).toContainText("Incorrect password");
    expect((await app.api("state")).status).toBe(423);
    await page.getByLabel("Database password").fill(password);
    await page.getByRole("button", { name: "Unlock Kestrel" }).click();
    await expect(page.getByLabel(`Edit profile for ${name}`)).toBeVisible();
    await page.reload();
    await expect(page.getByLabel(`Edit profile for ${name}`)).toBeVisible();
    expect((await (await app.api("setup")).json()).enabled).toBe(false);
  } finally {
    await client.close();
    await app.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

test("an unfinished setup resumes at connections with a narrow window and can skip MCP", async ({
  page,
}) => {
  const root = mkdtempSync(join(tmpdir(), "kestrel interrupted "));
  let app = await launch(root);
  try {
    expect((await app.api("setup", { action: "create", password })).ok).toBe(true);
    await app.stop();
    app = await launch(root);
    await page.setViewportSize({ width: 390, height: 520 });
    await page.goto(app.url);
    await page.getByLabel("Database password").fill(password);
    await page.getByRole("button", { name: "Unlock Kestrel" }).click();
    await expect(page.getByText("Connect your AI tools")).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
    await page.getByText("Skip for now").click();
    await page.getByLabel("Display name").fill(name);
    await page.getByText("Launch Kestrel").click();
    await expect(page.getByLabel("Open sidebar")).toBeVisible();
    const state = await (await app.api("state")).json();
    expect(state.issues).toHaveLength(0);
    expect(state.spaces).toEqual([expect.objectContaining({ id: "personal", name: "Personal" })]);
    expect(state.projects).toEqual([expect.objectContaining({ key: "PER", name: "Personal" })]);
    expect(state.options.destination).toBe("personal");
    expect(state.options).toMatchObject({ desktopMcp: false, aiWrites: false, autoStart: false });
    expect(existsSync(join(root, ".gemini"))).toBe(false);
  } finally {
    await app.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

test("Personal is the initial project and the Mac folder picker respects selection and cancellation", async ({
  page,
}) => {
  const root = mkdtempSync(join(tmpdir(), "kestrel folders "));
  const app = await launch(root);
  try {
    expect((await app.api("setup", { action: "create", password })).ok).toBe(true);
    expect((await app.api("setup", { action: "finish", name })).ok).toBe(true);
    await page.addInitScript(() => {
      let first = true;
      Object.defineProperty(window, "webkit", {
        value: {
          messageHandlers: {
            kestrelFolder: {
              async postMessage(kind: string) {
                if (kind === "discovery") return "/Volumes/Projects";
                if (first) {
                  first = false;
                  return null;
                }
                return "/Users/test/Documents/My project";
              },
            },
          },
        },
      });
    });
    await page.goto(app.url);
    await expect(page.getByLabel("Switch workspace")).toHaveText("Personal");
    await expect(page.locator("body")).not.toContainText("HLD");
    await page.keyboard.press("c");
    await expect(page.locator("dialog").getByLabel("Project", { exact: true })).toContainText(
      "Personal",
    );
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "Projects", exact: true }).click();
    await expect(page.getByText(/When macOS asks/)).toContainText("Files & Folders");
    await page.getByRole("button", { name: "Connect repository", exact: true }).click();
    const folder = page.getByLabel("Local Git repository");
    await folder.fill("/original");
    const pick = page.getByRole("button", { name: "Choose repository…" });
    await pick.click();
    await expect(folder).toHaveValue("/original");
    await pick.click();
    await expect(folder).toHaveValue("/Users/test/Documents/My project");
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await page.getByText("Git & sync", { exact: true }).click();
    const add = page.getByRole("button", { name: "Add folder…" });
    await add.click();
    await add.click();
    await expect(page.getByLabel("Folders to scan, one per line")).toHaveValue(
      "~/Desktop/Code\n/Volumes/Projects",
    );
  } finally {
    await app.stop();
    rmSync(root, { recursive: true, force: true });
  }
});
