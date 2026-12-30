import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type TestContext, test } from "node:test";
import { installClient } from "../src/server/clients";
import { Tracker } from "../src/server/tracker";
import { openVault } from "../src/server/vault";
import { createIssue } from "../src/shared/model";
import { dropFactory, dropSearch } from "./team";

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "kestrel desktop "));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}
const config = {
  command: "/Applications/Kestrel.app/Contents/MacOS/node",
  args: ["/Test app/bridge.mjs", "/Local database"],
};

test("client setup preserves settings and backs up the original only once", (t) => {
  const root = fixture(t);
  const path = join(root, ".gemini/settings.json");
  const original = { theme: "Dark", mcpServers: { another: { command: "other" } } };
  mkdirSync(dirname(path));
  writeFileSync(path, JSON.stringify(original));
  installClient(root, "gemini", config);
  installClient(root, "gemini", config);
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), {
    ...original,
    mcpServers: { ...original.mcpServers, kestrel: config },
  });
  const backups = readdirSync(dirname(path)).filter((file) => file.endsWith(".bak"));
  assert.equal(backups.length, 1);
  const backup = join(dirname(path), backups[0]);
  assert.equal(statSync(backup).mode & 0o777, 0o600);
  assert.equal(readFileSync(backup, "utf8"), JSON.stringify(original));
  assert.throws(
    () => installClient(root, "gemini", { ...config, command: "other" }),
    /different Kestrel/,
  );
  writeFileSync(path, "{ invalid");
  assert.throws(() => installClient(root, "gemini", config), /existing configuration/);
  assert.equal(readFileSync(path, "utf8"), "{ invalid");
});

test("the ChatGPT desktop plugin declares the local server in the personal directory", (t) => {
  const root = fixture(t);
  const path = join(root, ".agents/plugins/marketplace.json");
  mkdirSync(dirname(path), { recursive: true });
  const other = { name: "old-plugin", source: "./plugins/old-plugin" };
  writeFileSync(path, JSON.stringify({ name: "my-marketplace", plugins: [other] }));
  installClient(root, "chatgpt", config);
  installClient(root, "chatgpt", config);
  const market = JSON.parse(readFileSync(path, "utf8"));
  assert.equal(market.name, "my-marketplace");
  assert.equal(market.plugins.length, 2);
  assert.deepEqual(market.plugins[0], other);
  const plugin = join(root, market.plugins[1].source.path);
  const manifest = JSON.parse(readFileSync(join(plugin, ".codex-plugin/plugin.json"), "utf8"));
  assert.equal(manifest.name, "kestrel");
  assert.deepEqual(JSON.parse(readFileSync(join(plugin, manifest.mcpServers), "utf8")), {
    mcpServers: { kestrel: config },
  });
  assert.throws(() => installClient(root, "chatgpt", { ...config, args: [] }), /different Kestrel/);
});

test("the desktop vault rejects replacement and keeps both example reviewers and local edits", (t) => {
  const file = join(fixture(t), "kestrel.sqlite");
  const password = "a temporary database password";
  const db = openVault(file, password, true, true);
  try {
    const service = new Tracker(db, "personal");
    service.finishSetup("Test Reviewer");
    assert.ok(service.issues().some((i) => i.example && i.reviewer === "Test Reviewer"));
    service.createPlan({ title: "Private idea" });
    service.setDesktopMcp(true);
    assert.throws(() => openVault(file, password, true), /already exists/);
    assert.throws(() => service.finishSetup("Other name"), /already complete/);
  } finally {
    db.close();
  }
  const reopened = openVault(file, password, false);
  try {
    const state = new Tracker(reopened, "personal").state();
    assert.equal(state.name, "Test Reviewer");
    assert.equal(state.plans[0].title, "Private idea");
    assert.equal(state.options.desktopMcp, true);
  } finally {
    reopened.close();
  }
});

test("desktop upgrades remove only unused starter projects and preserve project history", (t) => {
  for (const variant of ["empty", "used", "custom"]) {
    const file = join(fixture(t), "kestrel.sqlite");
    const password = "a temporary database password";
    const db = openVault(file, password, true);
    let issue = "";
    try {
      db.exec(`
        INSERT INTO workspaces VALUES ('hld','HLD',NULL);
        INSERT INTO projects(key,workspace,name,icon) VALUES
          ('KES','hld','Kestrel','kestrel'),
          ('WEB','hld','HLD Web','globe'),
          ('INF','hld','Infrastructure','layers');
        UPDATE settings SET options=json_set(options,'$.destination','hld');
      `);
      const old = new Tracker(db, "hld");
      old.finishSetup("Test user");
      if (variant === "used") {
        issue = old.create(createIssue.parse({ title: "Saved work", project: "WEB" })).key;
        old.createPlan({ title: "Keep this plan", project: "INF" });
      }
      if (variant === "custom") {
        db.exec(
          "UPDATE workspaces SET name='Design' WHERE id='hld'; UPDATE projects SET name='Client' WHERE key='WEB'",
        );
      }
      db.exec(
        `${dropFactory} ${dropSearch} ALTER TABLE issues DROP COLUMN modelOverride; ALTER TABLE resolution_sessions DROP COLUMN model; PRAGMA user_version=9;`,
      );
    } finally {
      db.close();
    }
    const updated = openVault(file, password, false);
    try {
      const personal = new Tracker(updated, "personal");
      assert.equal(updated.prepare("PRAGMA user_version").get()?.user_version, 14);
      assert.deepEqual(updated.prepare("PRAGMA foreign_key_check").all(), []);
      assert.equal(personal.projects()[0].name, "Personal");
      const previous = new Tracker(updated, "hld");
      if (variant === "empty") {
        assert.equal(personal.options().destination, "personal");
        assert.deepEqual(
          personal.spaces().map((s) => s.id),
          ["personal"],
        );
        assert.deepEqual(previous.projects(), []);
      } else if (variant === "used") {
        assert.equal(previous.get(issue).title, "Saved work");
        assert.equal(previous.plans()[0].title, "Keep this plan");
        assert.equal(previous.project("WEB").name, "Website");
        assert.equal(previous.spaces().find((s) => s.id === "hld")?.name, "Work");
      } else {
        assert.equal(previous.spaces().find((s) => s.id === "hld")?.name, "Design");
        assert.equal(previous.project("WEB").name, "Client");
        assert.equal(personal.options().destination, "hld");
      }
    } finally {
      updated.close();
    }
  }
});
