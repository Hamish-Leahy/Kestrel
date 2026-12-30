import { lstat, readdir, unlink } from "node:fs/promises";
import { basename, join } from "node:path";
import type { BackupRetention, BackupRun, BackupSchedule, BackupStatus } from "../shared/model";
import { backupsDir, type Database, snapshot, transaction } from "./storage";

const hour = 3_600_000;
// Only names snapshot() writes. Retention leaves every other file and folder alone.
const snapshotName = /^kestrel-(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2}\.\d{3})Z\.sqlite$/;

type Finished = Exclude<BackupRun, { state: "running" }>;
type Row = {
  state: BackupRun["state"];
  startedAt: string;
  finishedAt: string;
  path: string;
  error: string;
};

export function lastBackup(db: Database): BackupRun | null {
  const row = db
    .prepare("SELECT state,startedAt,finishedAt,path,error FROM backup_status WHERE id=1")
    .get() as Row | undefined;
  if (!row) return null;
  const { state, startedAt, finishedAt, path, error } = row;
  if (state === "running") return { state, startedAt };
  if (state === "ok") return { state, startedAt, finishedAt, path };
  return { state, startedAt, finishedAt, error };
}

function nextBackup(schedule: BackupSchedule, last: BackupRun | null, now: Date) {
  if (!schedule.enabled) return null;
  if (!last) return now;
  // A failed run retries within the hour instead of waiting a whole interval.
  const wait = last.state === "failed" ? hour : schedule.intervalHours * hour;
  return new Date(Date.parse(last.startedAt) + wait);
}

function expired(names: string[], retention: BackupRetention, now: Date, keep: string) {
  const dated = names
    .filter((name) => name !== keep)
    .flatMap((name) => {
      const match = snapshotName.exec(name);
      const time = match ? Date.parse(`${match[1]}T${match[2]}:${match[3]}:${match[4]}Z`) : Number.NaN;
      return Number.isNaN(time) ? [] : [{ name, time }];
    })
    .sort((a, b) => b.time - a.time);
  if (retention.kind === "count") return dated.slice(retention.count - 1).map((s) => s.name);
  const cutoff = now.getTime() - retention.days * 24 * hour;
  return dated.filter((s) => s.time < cutoff).map((s) => s.name);
}

const reason = (error: unknown) => (error instanceof Error ? error.message : String(error));

export class BackupScheduler {
  private readonly dir: string;
  private readonly now: () => Date;
  private readonly save: (db: Database, dir: string) => Promise<string>;

  constructor(
    private readonly db: Database,
    private readonly schedule: () => BackupSchedule,
    options: {
      dir?: string;
      now?: () => Date;
      save?: (db: Database, dir: string) => Promise<string>;
    } = {},
  ) {
    this.dir = options.dir ?? backupsDir;
    this.now = options.now ?? (() => new Date());
    this.save = options.save ?? snapshot;
  }

  // Safe to call from overlapping timers and processes: the SQLite claim admits one run per due time.
  async tick(): Promise<BackupRun | null> {
    const startedAt = this.claim();
    if (!startedAt) return null;
    const run = await this.run(startedAt);
    transaction(this.db, () => {
      const changed = this.db
        .prepare(`UPDATE backup_status SET state=?,finishedAt=?,path=?,error=?
          WHERE id=1 AND state='running' AND startedAt=?`)
        .run(
          run.state,
          run.finishedAt,
          run.state === "ok" ? run.path : null,
          run.state === "failed" ? run.error : null,
          startedAt,
        );
      if (changed.changes) this.db.exec("UPDATE settings SET revision=revision+1");
    });
    return run;
  }

  async status(): Promise<BackupStatus> {
    const last = lastBackup(this.db);
    const entries = await readdir(this.dir, { withFileTypes: true, recursive: true }).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return [];
        throw error;
      },
    );
    const files = entries.filter((entry) => entry.isFile());
    const sizes = await Promise.all(
      files.map((entry) =>
        lstat(join(entry.parentPath, entry.name)).then(
          (stats) => stats.size,
          () => 0,
        ),
      ),
    );
    return {
      last,
      next: nextBackup(this.schedule(), last, this.now())?.toISOString() ?? null,
      folder: this.dir,
      bytes: sizes.reduce((total, size) => total + size, 0),
      snapshots: files.filter((entry) => entry.parentPath === this.dir && snapshotName.test(entry.name))
        .length,
    };
  }

  private due(now: Date) {
    const next = nextBackup(this.schedule(), lastBackup(this.db), now);
    return next !== null && next <= now;
  }

  private claim() {
    const now = this.now();
    // Check before taking the write lock so an idle minute costs one read.
    if (!this.due(now)) return null;
    return transaction(this.db, () => {
      if (!this.due(now)) return null;
      const startedAt = now.toISOString();
      this.db
        .prepare(`INSERT INTO backup_status(id,state,startedAt) VALUES(1,'running',?)
          ON CONFLICT(id) DO UPDATE SET state='running',startedAt=excluded.startedAt,
            finishedAt=NULL,path=NULL,error=NULL`)
        .run(startedAt);
      this.db.exec("UPDATE settings SET revision=revision+1");
      return startedAt;
    });
  }

  private async run(startedAt: string): Promise<Finished> {
    const failed = (error: string): Finished => ({
      state: "failed",
      startedAt,
      finishedAt: this.now().toISOString(),
      error,
    });
    let path: string;
    try {
      path = await this.save(this.db, this.dir);
    } catch (error) {
      return failed(`Couldn't save a backup: ${reason(error)}`);
    }
    try {
      await this.prune(this.schedule().retention, basename(path));
    } catch (error) {
      return failed(`Saved ${path}, but couldn't remove old backups: ${reason(error)}`);
    }
    return { state: "ok", startedAt, finishedAt: this.now().toISOString(), path };
  }

  private async prune(retention: BackupRetention, keep: string) {
    const entries = await readdir(this.dir, { withFileTypes: true });
    const files = entries.filter((entry) => entry.isFile()).map((entry) => entry.name);
    for (const name of expired(files, retention, this.now(), keep))
      await unlink(join(this.dir, name)).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });
  }
}
