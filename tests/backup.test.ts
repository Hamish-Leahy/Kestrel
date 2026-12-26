import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { backupDatabase } from "../src/server/backup";

function temp(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "kestrel-backup-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("backup refuses to create a database when none exists", async (t) => {
  const dir = temp(t);
  const file = join(dir, "kestrel.sqlite");
  await assert.rejects(() => backupDatabase(file), /No Kestrel database/);
  assert.equal(existsSync(file), false);
});
