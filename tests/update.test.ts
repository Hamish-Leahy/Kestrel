import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import { openDatabase } from "../src/server/storage";
import { authorize, prepareUpdate } from "../src/server/update";
import { dropFactory, dropSearch } from "./team";

function temp(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "kestrel-update-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("update password requires confirmation and allows retries", (t) => {
  const dir = temp(t);
  const password = "local secret";
  const attempt = ["wrong", password];
  assert.throws(() => authorize(dir, () => "short"), /8 characters/);
  assert.throws(() => authorize(dir, () => attempt.pop() ?? ""), /match/);
  authorize(dir, () => password);
  assert.ok(!readFileSync(join(dir, ".update-password"), "utf8").includes(password));
  assert.throws(() => authorize(dir, () => "wrong"), /Incorrect/);
  let count = 0;
  authorize(dir, () => (++count === 2 ? password : "wrong"));
  assert.equal(count, 2);
});

test("update checks a migrated copy and preserves the original WAL data and schema", async (t) => {
  const dir = temp(t);
  const file = join(dir, "live.sqlite");
  const path = join(dir, "snapshot.sqlite");
  const save = async (db: DatabaseSync) => {
    await backup(db, path);
    return path;
  };
  assert.equal(await prepareUpdate(file, save), undefined);
  const db = openDatabase(file);
  db.exec(
    `${dropFactory} ${dropSearch} DROP TABLE plans; ALTER TABLE issues DROP COLUMN modelOverride; ALTER TABLE resolution_sessions DROP COLUMN model; PRAGMA user_version=6; UPDATE settings SET name='Preserved'`,
  );
  assert.equal(await prepareUpdate(file, save), path);
  db.close();
  for (const name of [file, path]) {
    const before = new DatabaseSync(name);
    assert.equal(before.prepare("PRAGMA user_version").get()?.user_version, 6);
    before.close();
    const after = openDatabase(name);
    assert.equal(after.prepare("SELECT name FROM settings").get()?.name, "Preserved");
    after.prepare("SELECT draft,checkAfter FROM pull_requests").all();
    after.close();
  }
  const newer = new DatabaseSync(file);
  newer.exec("PRAGMA user_version=999");
  newer.close();
  await assert.rejects(prepareUpdate(file, save), /Update Kestrel/);
});
