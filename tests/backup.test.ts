import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import { backupDatabase } from "../src/server/backup";
import { BackupScheduler } from "../src/server/backup-schedule";
import { type Database, openDatabase, snapshot } from "../src/server/storage";
import { Tracker } from "../src/server/tracker";
import { type BackupSchedule, createIssue, preferences } from "../src/shared/model";
import { dropBackupStatus } from "./team";

const hour = 3_600_000;
const start = new Date("2026-12-30T09:00:00.000Z");
const nameAt = (time: Date) => `kestrel-${time.toISOString().replaceAll(":", "-")}.sqlite`;
const ago = (time: Date, ms: number) => new Date(time.getTime() - ms);

function temp(t: TestContext) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "kestrel-backup-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// Drives the scheduler the way the server does: the schedule comes from saved Settings.
function setup(t: TestContext, schedule?: BackupSchedule) {
  const dir = temp(t);
  const file = join(dir, "kestrel.sqlite");
  const db = openDatabase(file);
  t.after(() => db.close());
  const tracker = new Tracker(db, "personal");
  if (schedule)
    tracker.configure(
      tracker.settings().name,
      { name: "Personal", logo: null },
      {
        ...tracker.options(),
        backups: schedule,
      },
    );
  const backups = join(dir, "backups");
  mkdirSync(backups);
  const clock = { now: start };
  const saved: string[] = [];
  let failure: Error | undefined;
  const scheduler = new BackupScheduler(db, () => new Tracker(db, "personal").options().backups, {
    dir: backups,
    now: () => clock.now,
    save: async (_db, folder) => {
      if (failure) throw failure;
      const path = join(folder, nameAt(clock.now));
      writeFileSync(path, "snapshot");
      saved.push(path);
      return path;
    },
  });
  return {
    db,
    file,
    tracker,
    backups,
    clock,
    saved,
    scheduler,
    fail: (error?: Error) => {
      failure = error;
    },
    plant: (...names: string[]) => {
      for (const name of names) writeFileSync(join(backups, name), "old");
    },
    files: () => readdirSync(backups).sort(),
  };
}

const enabled = (retention: BackupSchedule["retention"], intervalHours = 6): BackupSchedule => ({
  enabled: true,
  intervalHours,
  retention,
});

test("backup refuses to create a database when none exists", async (t) => {
  const dir = temp(t);
  const file = join(dir, "kestrel.sqlite");
  await assert.rejects(() => backupDatabase(file), /No Kestrel database/);
  assert.equal(existsSync(file), false);
});

test("a failed snapshot leaves nothing that looks like a backup", async (t) => {
  const dir = temp(t);
  const failing: Database = {
    exec() {},
    close() {},
    prepare: () =>
      ({
        run(path: string) {
          writeFileSync(path, "half a database");
          throw new Error("disk full");
        },
      }) as unknown as ReturnType<Database["prepare"]>,
  };
  await assert.rejects(() => snapshot(failing, dir), /disk full/);
  assert.deepEqual(readdirSync(dir), []);
});

test("scheduled backups stay off until Settings enable them", async (t) => {
  assert.equal(preferences.parse({}).backups.enabled, false);
  const { scheduler, tracker, files, clock } = setup(t);
  assert.equal(tracker.options().backups.enabled, false);
  clock.now = new Date(start.getTime() + 1000 * hour);
  assert.equal(await scheduler.tick(), null);
  assert.deepEqual(files(), []);
  assert.equal(tracker.state().backup, null);
});

test("settings validate and persist the backup schedule", (t) => {
  const { tracker } = setup(t);
  const schedule = enabled({ kind: "days", days: 30 }, 12);
  tracker.configure(
    tracker.settings().name,
    { name: "Personal", logo: null },
    {
      ...tracker.options(),
      backups: schedule,
    },
  );
  assert.deepEqual(tracker.options().backups, schedule);
  for (const backups of [
    { ...schedule, intervalHours: 0 },
    { ...schedule, intervalHours: 1.5 },
    { ...schedule, retention: { kind: "count", count: 0 } },
    { ...schedule, retention: { kind: "days", count: 3 } },
    { ...schedule, retention: { kind: "forever" } },
  ])
    assert.equal(preferences.safeParse({ backups }).success, false, JSON.stringify(backups));
});

test("the schedule runs once per interval, including overlapping ticks", async (t) => {
  const { scheduler, saved, clock, tracker } = setup(t, enabled({ kind: "count", count: 10 }));
  const before = tracker.settings().revision;
  const [first, second] = await Promise.all([scheduler.tick(), scheduler.tick()]);
  assert.equal(first?.state, "ok");
  assert.equal(second, null);
  assert.equal(saved.length, 1);
  assert.ok(tracker.settings().revision > before, "open windows refresh after a run");

  clock.now = new Date(start.getTime() + 6 * hour - 1);
  assert.equal(await scheduler.tick(), null);
  clock.now = new Date(start.getTime() + 6 * hour);
  assert.equal((await scheduler.tick())?.state, "ok");
  assert.equal(saved.length, 2);
  assert.deepEqual(tracker.state().backup, {
    state: "ok",
    startedAt: clock.now.toISOString(),
    finishedAt: clock.now.toISOString(),
    path: saved[1],
  });
});

test("count retention keeps the newest snapshots and every other file", async (t) => {
  const { scheduler, plant, files, backups, saved } = setup(t, enabled({ kind: "count", count: 3 }));
  const snapshots = [1, 2, 3, 4, 5].map((days) => nameAt(ago(start, days * 24 * hour)));
  const others = [
    "notes.txt",
    "kestrel-manual-copy.sqlite",
    `${nameAt(ago(start, 90 * 24 * hour))}.bak`,
    `.${nameAt(ago(start, 90 * 24 * hour))}.partial`,
    "kestrel-2020-13-45T99-00-00.000Z.sqlite",
  ];
  plant(...snapshots, ...others);
  mkdirSync(join(backups, "pre-update.AbC123"));
  writeFileSync(join(backups, "pre-update.AbC123", nameAt(ago(start, 400 * 24 * hour))), "updater");
  const outside = join(backups, "..", "elsewhere.sqlite");
  writeFileSync(outside, "keep me");
  const linked = nameAt(ago(start, 300 * 24 * hour));
  symlinkSync(outside, join(backups, linked));

  assert.equal((await scheduler.tick())?.state, "ok");
  assert.deepEqual(
    files(),
    [...others, linked, "pre-update.AbC123", snapshots[0], snapshots[1], nameAt(start)].sort(),
  );
  assert.equal(saved.length, 1);
  assert.deepEqual(readdirSync(join(backups, "pre-update.AbC123")).length, 1);
  assert.equal(readFileSync(outside, "utf8"), "keep me");
});

test("day retention removes only snapshots older than the window", async (t) => {
  const { scheduler, plant, files } = setup(t, enabled({ kind: "days", days: 30 }));
  const recent = nameAt(ago(start, 29 * 24 * hour));
  const old = nameAt(ago(start, 31 * 24 * hour));
  plant(recent, old, "readme.md");
  assert.equal((await scheduler.tick())?.state, "ok");
  assert.deepEqual(files(), [nameAt(start), recent, "readme.md"].sort());
});

test("a failed run is recorded, survives a restart, retries within the hour and never prunes", async (t) => {
  const { scheduler, plant, files, clock, fail, file, db } = setup(
    t,
    enabled({ kind: "count", count: 1 }, 24),
  );
  const old = nameAt(ago(start, 24 * hour));
  plant(old);
  fail(new Error("disk full"));
  const run = await scheduler.tick();
  assert.ok(run?.state === "failed");
  assert.match(run.error, /disk full/);
  assert.deepEqual(files(), [old]);
  assert.deepEqual(new Tracker(db, "personal").state().backup, run);

  // A second connection reads only what SQLite kept, as a restarted server would.
  const reopened = openDatabase(file);
  t.after(() => reopened.close());
  assert.deepEqual(new Tracker(reopened, "personal").state().backup, run);

  const restarted = new BackupScheduler(
    reopened,
    () => new Tracker(reopened, "personal").options().backups,
    {
      dir: join(file, "..", "backups"),
      now: () => clock.now,
      save: async (_db, folder) => {
        const path = join(folder, nameAt(clock.now));
        writeFileSync(path, "snapshot");
        return path;
      },
    },
  );
  clock.now = new Date(start.getTime() + hour - 1);
  assert.equal(await restarted.tick(), null);
  clock.now = new Date(start.getTime() + hour);
  assert.equal((await restarted.tick())?.state, "ok");
  assert.deepEqual(files(), [nameAt(clock.now)]);
});

test("status reports the schedule, last run and the whole folder size", async (t) => {
  const { scheduler, plant, backups } = setup(t, enabled({ kind: "count", count: 10 }, 8));
  assert.deepEqual(await scheduler.status(), {
    last: null,
    next: start.toISOString(),
    folder: backups,
    bytes: 0,
    snapshots: 0,
  });
  plant("notes.txt");
  mkdirSync(join(backups, "pre-update.Xy"));
  writeFileSync(join(backups, "pre-update.Xy", nameAt(ago(start, hour))), "12345");
  const run = await scheduler.tick();
  const status = await scheduler.status();
  assert.deepEqual(status, {
    last: run,
    next: new Date(start.getTime() + 8 * hour).toISOString(),
    folder: backups,
    bytes: "old".length + "12345".length + "snapshot".length,
    snapshots: 1,
  });
  rmSync(backups, { recursive: true });
  assert.equal((await scheduler.status()).bytes, 0);
});

test("a real scheduled snapshot is a readable copy of the database", async (t) => {
  const dir = temp(t);
  const db = openDatabase(join(dir, "kestrel.sqlite"));
  t.after(() => db.close());
  const tracker = new Tracker(db, "personal");
  const issue = tracker.create(createIssue.parse({ title: "Survives a backup", project: "PER" }));
  const scheduler = new BackupScheduler(db, () => enabled({ kind: "count", count: 5 }), {
    dir: join(dir, "backups"),
  });
  const run = await scheduler.tick();
  assert.ok(run?.state === "ok");
  assert.deepEqual(readdirSync(join(dir, "backups")), [basename(run.path)]);
  const copy = new DatabaseSync(run.path, { readOnly: true });
  try {
    assert.equal(
      copy.prepare("SELECT title FROM issues WHERE key=?").get(issue.key)?.title,
      issue.title,
    );
  } finally {
    copy.close();
  }
});

test("version 13 databases gain backup status without losing data", (t) => {
  const dir = temp(t);
  const file = join(dir, "kestrel.sqlite");
  const old = openDatabase(file);
  const tracker = new Tracker(old, "personal");
  tracker.create(createIssue.parse({ title: "Kept across migration", project: "PER" }));
  const expected = tracker.state();
  old.exec(`${dropBackupStatus} PRAGMA user_version=13`);
  old.close();
  const migrated = openDatabase(file);
  t.after(() => migrated.close());
  assert.equal(migrated.prepare("PRAGMA user_version").get()?.user_version, 14);
  assert.deepEqual(new Tracker(migrated, "personal").state(), expected);
  assert.throws(() =>
    migrated.exec(
      "INSERT INTO backup_status(id,state,startedAt) VALUES(1,'ok','2026-12-30T00:00:00.000Z')",
    ),
  );
});
