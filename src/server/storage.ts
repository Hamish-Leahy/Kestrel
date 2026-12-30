import { existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { join, resolve } from "node:path";
import { backup, DatabaseSync, type StatementSync } from "node:sqlite";

import type { Draft } from "../shared/model";

// Only the subset shared by Node SQLite and the encrypted desktop driver.
export interface Database {
  exec(sql: string): void;
  prepare(sql: string): Pick<StatementSync, "get" | "all" | "run">;
  close(): void;
}

export const desktop = process.argv.includes("--desktop");
const installed = join(
  homedir(),
  "Library",
  "Application Support",
  desktop ? "Kestrel Desktop" : "Kestrel",
);
const useInstalled =
  process.env.KESTREL_DEV === "1" &&
  process.env.KESTREL_HOME === ".local/dev" &&
  existsSync(join(installed, ".installed-by-kestrel"));
export const home = resolve(useInstalled ? installed : process.env.KESTREL_HOME || installed);
export const databaseFile = join(home, "kestrel.sqlite");

export function openDatabase(path = databaseFile) {
  if (path === databaseFile) mkdirSync(home, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path);
  initialize(db);
  return db;
}

export function initialize(db: Database, encrypted = false, examples = false) {
  db.exec(
    "PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL",
  );
  const { user_version } = db.prepare("PRAGMA user_version").get() ?? {};
  if (user_version !== 14) {
    db.exec("PRAGMA foreign_keys=OFF");
    transaction(db, () => {
      const current = Number(db.prepare("PRAGMA user_version").get()?.user_version);
      if (current > 14) throw new Error("Update Kestrel before opening this database");
      if (current === 0) {
        db.exec(`
        CREATE TABLE settings (id INTEGER PRIMARY KEY CHECK(id=1), name TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1) STRICT;
        CREATE TABLE projects (
          key TEXT PRIMARY KEY, workspace TEXT NOT NULL,
          name TEXT NOT NULL, icon TEXT NOT NULL, path TEXT, next INTEGER NOT NULL DEFAULT 1,
          UNIQUE(workspace,name)
        ) STRICT;
        CREATE TABLE issues (
          key TEXT PRIMARY KEY, project TEXT NOT NULL REFERENCES projects(key), title TEXT NOT NULL,
          description TEXT NOT NULL, status TEXT NOT NULL, priority TEXT NOT NULL, assignee TEXT NOT NULL,
          labels TEXT NOT NULL CHECK(json_valid(labels)), due TEXT,
          parent TEXT REFERENCES issues(key), blockedBy TEXT REFERENCES issues(key), agent TEXT,
          version INTEGER NOT NULL DEFAULT 1, archived INTEGER NOT NULL DEFAULT 0, example INTEGER NOT NULL DEFAULT 0,
          created TEXT NOT NULL, updated TEXT NOT NULL
        ) STRICT;
        CREATE INDEX issue_queue ON issues(project,archived,assignee,status);
        CREATE TABLE events (
          id INTEGER PRIMARY KEY, key TEXT NOT NULL REFERENCES issues(key), actor TEXT NOT NULL,
          kind TEXT NOT NULL, body TEXT NOT NULL, time TEXT NOT NULL
        ) STRICT;
        CREATE INDEX issue_events ON events(key,kind,id);
        CREATE TABLE links (key TEXT NOT NULL REFERENCES issues(key), sha TEXT NOT NULL, PRIMARY KEY(key,sha)) STRICT;
        PRAGMA user_version=1;
      `);
        db.prepare("INSERT INTO settings(id,name) VALUES(1,?)").run(
          encrypted ? "" : process.env.KESTREL_NAME?.trim() || userInfo().username,
        );
        const insert = db.prepare(
          "INSERT INTO projects(key,workspace,name,icon,path) VALUES(?,?,?,?,?)",
        );
        insert.run("PER", "personal", "Personal", "box", null);
        if (!encrypted && process.env.KESTREL_REPO)
          insert.run("KES", "personal", "Kestrel", "kestrel", process.env.KESTREL_REPO);
        if (encrypted ? examples : process.env.KESTREL_EXAMPLES === "1") seed(db);
      }
      if (current < 2) {
        db.exec(`
          CREATE TABLE workspaces(id TEXT PRIMARY KEY,name TEXT COLLATE NOCASE UNIQUE NOT NULL,logo TEXT) STRICT;
          INSERT INTO workspaces VALUES ('personal','Personal',NULL);
          INSERT INTO workspaces SELECT 'hld','HLD',NULL WHERE EXISTS(SELECT 1 FROM projects WHERE workspace='hld');
          ALTER TABLE settings ADD COLUMN options TEXT NOT NULL DEFAULT '{}';
          CREATE TABLE next_projects(key TEXT PRIMARY KEY, workspace TEXT NOT NULL REFERENCES workspaces(id),
            name TEXT NOT NULL, icon TEXT NOT NULL,path TEXT,next INTEGER NOT NULL DEFAULT 1,logo TEXT,archived INTEGER NOT NULL DEFAULT 0,
            UNIQUE(workspace,name)) STRICT;
          INSERT INTO next_projects(key,workspace,name,icon,path,next) SELECT key,workspace,name,icon,path,next FROM projects;
          DROP TABLE projects;
          ALTER TABLE next_projects RENAME TO projects;
          CREATE TABLE excluded(path TEXT PRIMARY KEY) STRICT;
          ALTER TABLE issues ADD COLUMN source TEXT;
          ALTER TABLE issues ADD COLUMN sourceVersion INTEGER;
          CREATE UNIQUE INDEX source_issue ON issues(source) WHERE source IS NOT NULL;
          PRAGMA user_version=2;
        `);
        db.prepare("UPDATE settings SET options=?").run(
          JSON.stringify(
            encrypted
              ? { aiWrites: false, autoStart: false, t3Enabled: false }
              : {
                  autoConnect: process.env.KESTREL_AUTO === "1",
                  github: process.env.KESTREL_GITHUB === "1",
                  roots: process.env.KESTREL_CODE_ROOT ? [process.env.KESTREL_CODE_ROOT] : undefined,
                },
          ),
        );
        if (db.prepare("PRAGMA foreign_key_check").get())
          throw new Error("Migration failed the database relationship check");
      }
      if (current < 3) {
        db.exec(`
          ALTER TABLE issues ADD COLUMN reviewer TEXT;
          UPDATE issues SET reviewer=(SELECT name FROM settings) WHERE assignee='AI';
          CREATE TABLE IF NOT EXISTS resolution_sessions(
            key TEXT PRIMARY KEY REFERENCES issues(key) ON DELETE CASCADE,
            thread TEXT,link TEXT,status TEXT NOT NULL,branch TEXT NOT NULL,started TEXT NOT NULL
          ) STRICT;
          ALTER TABLE resolution_sessions ADD COLUMN reason TEXT;
          CREATE TABLE ai_jobs(key TEXT PRIMARY KEY REFERENCES issues(key) ON DELETE CASCADE,
            status TEXT NOT NULL,error TEXT,created TEXT NOT NULL) STRICT;
          CREATE TABLE alerts(id INTEGER PRIMARY KEY AUTOINCREMENT,key TEXT NOT NULL REFERENCES issues(key) ON DELETE CASCADE,
            message TEXT NOT NULL,time TEXT NOT NULL,seen INTEGER NOT NULL DEFAULT 0) STRICT;
          PRAGMA user_version=3;
        `);
      }
      if (current < 4) {
        db.exec(`
          CREATE TABLE pull_requests(
            key TEXT PRIMARY KEY REFERENCES issues(key) ON DELETE CASCADE,
            repo TEXT NOT NULL,branch TEXT NOT NULL,sha TEXT NOT NULL,number INTEGER,
            status TEXT NOT NULL,message TEXT NOT NULL,lease INTEGER NOT NULL DEFAULT 0
          ) STRICT;
          PRAGMA user_version=4;
        `);
      }
      if (current < 5) {
        db.exec(`
          ALTER TABLE pull_requests ADD COLUMN draft TEXT;
          ALTER TABLE pull_requests ADD COLUMN checkAfter INTEGER NOT NULL DEFAULT 0;
          PRAGMA user_version=5;
        `);
      }
      if (current < 6) {
        db.exec(`
          ALTER TABLE pull_requests ADD COLUMN resolvingKey TEXT REFERENCES issues(key) ON DELETE SET NULL;
          PRAGMA user_version=6;
        `);
      }
      if (current < 7) {
        db.exec(`
          CREATE TABLE plans (
            id INTEGER PRIMARY KEY AUTOINCREMENT, workspace TEXT NOT NULL REFERENCES workspaces(id),
            project TEXT REFERENCES projects(key) ON DELETE SET NULL, kind TEXT NOT NULL,
            title TEXT NOT NULL, description TEXT NOT NULL, criteria TEXT NOT NULL,
            horizon TEXT NOT NULL, priority TEXT NOT NULL,
            issue TEXT UNIQUE REFERENCES issues(key) ON DELETE SET NULL,
            archived INTEGER NOT NULL DEFAULT 0, version INTEGER NOT NULL DEFAULT 1,
            created TEXT NOT NULL, updated TEXT NOT NULL
          ) STRICT;
          CREATE INDEX workspace_plans ON plans(workspace,updated DESC);
          CREATE INDEX project_plans ON plans(project);
          PRAGMA user_version=7;
        `);
      }
      if (current < 8) {
        db.exec(`
          ALTER TABLE plans ADD COLUMN createdBy TEXT NOT NULL DEFAULT 'You';
          ALTER TABLE plans ADD COLUMN reviewSource TEXT;
          UPDATE plans SET reviewSource='Code generator'
            WHERE kind='Documentation' AND description GLOB 'Local snapshot of * at commit *. Scanned * tracked files, including * source files.*';
          PRAGMA user_version=8;
        `);
      }
      if (current < 9) {
        db.exec(`
          ALTER TABLE plans ADD COLUMN assignee TEXT NOT NULL DEFAULT 'Me'
            CHECK(assignee IN ('Me','AI','Unassigned'));
          UPDATE plans SET assignee='AI' WHERE createdBy!='You' AND reviewSource IS NOT NULL;
          PRAGMA user_version=9;
        `);
      }
      if (current < 10) {
        if (current > 0 && encrypted) migrateStarterWorkspace(db);
        if (db.prepare("PRAGMA foreign_key_check").get())
          throw new Error("Migration failed the database relationship check");
        db.exec("PRAGMA user_version=10");
      }
      if (current < 11)
        db.exec(`
       ALTER TABLE issues ADD COLUMN modelOverride TEXT;
       ALTER TABLE resolution_sessions ADD COLUMN model TEXT NOT NULL DEFAULT 'codex/gpt-5.6-luna';
       PRAGMA user_version=11;
      `);
      if (current < 12) createSearchIndex(db);
      if (current < 13) createFactoryTables(db);
      if (current < 14)
        db.exec(`
          CREATE TABLE backup_status(
            id INTEGER PRIMARY KEY CHECK(id=1),
            state TEXT NOT NULL CHECK(state IN ('running','ok','failed')),
            startedAt TEXT NOT NULL,
            finishedAt TEXT,
            path TEXT,
            error TEXT,
            CHECK((state='running')=(finishedAt IS NULL)),
            CHECK((state='ok')=(path IS NOT NULL)),
            CHECK((state='failed')=(error IS NOT NULL))
          ) STRICT;
          PRAGMA user_version=14;
        `);
    });
    db.exec("PRAGMA foreign_keys=ON");
  }
}

function createFactoryTables(db: Database) {
  db.exec(`
    CREATE TABLE factories(
      id TEXT PRIMARY KEY,
      workspace TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      project TEXT UNIQUE REFERENCES projects(key) ON DELETE CASCADE,
      mode TEXT NOT NULL CHECK(mode IN ('running','draining','paused')),
      autonomy TEXT NOT NULL CHECK(autonomy IN ('supervised','auto_pr','auto_merge')),
      maxConcurrency INTEGER NOT NULL,
      providerPool TEXT NOT NULL CHECK(json_valid(providerPool)),
      verifyCommand TEXT NOT NULL,
      reviewModel TEXT,
      maxAttempts INTEGER NOT NULL,
      dailyBudgetUsd REAL,
      allowImportedAutoMerge INTEGER NOT NULL DEFAULT 0,
      updated TEXT NOT NULL
    ) STRICT;
    CREATE UNIQUE INDEX factories_workspace_default ON factories(workspace) WHERE project IS NULL;

    CREATE TABLE factory_runs(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      issueKey TEXT NOT NULL REFERENCES issues(key) ON DELETE CASCADE,
      stage TEXT NOT NULL CHECK(stage IN ('implement','verify','review','integrate','deconflict')),
      attempt INTEGER NOT NULL DEFAULT 1,
      maxAttempts INTEGER NOT NULL DEFAULT 3,
      status TEXT NOT NULL CHECK(status IN ('queued','leased','running','passed','failed','retry_wait','needs_human','canceled')),
      provider TEXT,
      model TEXT,
      threadId TEXT,
      branch TEXT,
      worktreePath TEXT,
      baseSha TEXT,
      headSha TEXT,
      treeSha TEXT,
      leaseUntil INTEGER NOT NULL DEFAULT 0,
      nextRetryAt TEXT,
      costUsd REAL,
      summary TEXT,
      error TEXT,
      createdAt TEXT NOT NULL,
      startedAt TEXT,
      finishedAt TEXT
    ) STRICT;
    CREATE INDEX factory_runs_active ON factory_runs(status, nextRetryAt, id);
    CREATE INDEX factory_runs_issue ON factory_runs(issueKey, id DESC);
    CREATE INDEX factory_runs_branch ON factory_runs(branch);

    CREATE TABLE cron_jobs(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      workspace TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      project TEXT REFERENCES projects(key) ON DELETE CASCADE,
      name TEXT NOT NULL,
      schedule TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('dispatch_sweep','repo_audit','pr_integrate','worktree_gc','custom_agent')),
      prompt TEXT NOT NULL,
      modelOverride TEXT,
      enabled INTEGER NOT NULL DEFAULT 1,
      nextRunAt TEXT NOT NULL,
      lastRunAt TEXT,
      lastStatus TEXT CHECK(lastStatus IS NULL OR lastStatus IN ('running','ok','failed','skipped')),
      lastError TEXT,
      updated TEXT NOT NULL
    ) STRICT;
    CREATE INDEX cron_jobs_due ON cron_jobs(enabled, nextRunAt);

    CREATE TABLE cron_runs(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      jobId INTEGER NOT NULL REFERENCES cron_jobs(id) ON DELETE CASCADE,
      scheduledFor TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('running','ok','failed','skipped')),
      summary TEXT NOT NULL,
      startedAt TEXT NOT NULL,
      finishedAt TEXT,
      UNIQUE(jobId, scheduledFor)
    ) STRICT;
    CREATE INDEX cron_runs_job ON cron_runs(jobId, id DESC);
  `);
  if (db.prepare("PRAGMA foreign_key_check").get())
    throw new Error("Migration failed the database relationship check");
  db.exec("PRAGMA user_version=13;");
}

// Triggers keep the index in the same transaction as every write, whichever process makes it.
// search_docs supplies stable rowids because VACUUM can renumber the implicit ones on issues.
function createSearchIndex(db: Database) {
  const issue = (row: string) =>
    `${row}.key,${row}.title,(SELECT group_concat(value,' ') FROM json_each(${row}.labels)),${row}.description`;
  const plan = (row: string) =>
    `${row}.issue,${row}.title,concat_ws(' ',${row}.kind,${row}.project),concat_ws(char(10),${row}.description,${row}.criteria)`;
  const sync = (
    table: "issues" | "plans",
    ref: "issue" | "plan",
    id: string,
    text: (row: string) => string,
    columns: string,
  ) => {
    const doc = (row: string) => `(SELECT id FROM search_docs WHERE ${ref}=${row}.${id})`;
    const values = (row: string) =>
      columns
        .split(",")
        .map((column) => `${row}.${column}`)
        .join();
    return `
      INSERT INTO search_docs(${ref}) SELECT ${id} FROM ${table};
      INSERT INTO search_index(rowid,key,title,labels,body)
        SELECT d.id,${text("t")} FROM ${table} t JOIN search_docs d ON d.${ref}=t.${id};
      CREATE TRIGGER ${ref}_search_insert AFTER INSERT ON ${table} BEGIN
        INSERT INTO search_docs(${ref}) VALUES(new.${id});
        INSERT INTO search_index(rowid,key,title,labels,body) VALUES(${doc("new")},${text("new")});
      END;
      CREATE TRIGGER ${ref}_search_update AFTER UPDATE OF ${columns} ON ${table}
        WHEN (${values("old")}) IS NOT (${values("new")}) BEGIN
        UPDATE search_index SET (key,title,labels,body)=(SELECT ${text("new")}) WHERE rowid=${doc("new")};
      END;
      CREATE TRIGGER ${ref}_search_delete AFTER DELETE ON ${table} BEGIN
        DELETE FROM search_index WHERE rowid=${doc("old")};
        DELETE FROM search_docs WHERE ${ref}=old.${id};
      END;
    `;
  };
  db.exec(`
    CREATE TABLE search_docs(id INTEGER PRIMARY KEY,issue TEXT UNIQUE,plan INTEGER UNIQUE,
      CHECK((issue IS NULL)<>(plan IS NULL))) STRICT;
    CREATE VIRTUAL TABLE search_index USING fts5(key,title,labels,body,
      tokenize='unicode61 remove_diacritics 2',prefix='1 2 3');
    ${sync("issues", "issue", "key", issue, "title,description,labels")}
    ${sync("plans", "plan", "id", plan, "issue,title,kind,project,description,criteria")}
    PRAGMA user_version=12;
  `);
}

// Old desktop installers created three projects even when examples were declined.
// Only remove an untouched, empty set. Keep IDs and links for populated workspaces.
function migrateStarterWorkspace(db: Database) {
  const starter = db
    .prepare(`
    SELECT 1 FROM workspaces WHERE id='hld' AND name='HLD' AND logo IS NULL
      AND EXISTS (SELECT 1 FROM workspaces WHERE id='personal')
      AND (SELECT count(*) FROM projects WHERE workspace='hld' AND path IS NULL
        AND logo IS NULL AND archived=0 AND (key, name, icon) IN (
          ('KES','Kestrel','kestrel'), ('WEB','HLD Web','globe'), ('INF','Infrastructure','layers')
        ))=3
  `)
    .get();
  if (!starter) return;
  const used = db
    .prepare(`
    SELECT 1 WHERE EXISTS (SELECT 1 FROM projects WHERE workspace='hld'
      AND (key NOT IN ('KES','WEB','INF') OR next<>1))
      OR EXISTS (SELECT 1 FROM issues WHERE project IN ('KES','WEB','INF'))
      OR EXISTS (SELECT 1 FROM plans WHERE workspace='hld')
  `)
    .get();
  if (used) {
    db.exec(`
      UPDATE workspaces SET name='Work' WHERE id='hld'
        AND NOT EXISTS (SELECT 1 FROM workspaces WHERE name='Work');
      UPDATE projects SET name='Website' WHERE key='WEB'
        AND NOT EXISTS (SELECT 1 FROM projects WHERE workspace='hld' AND name='Website' COLLATE NOCASE);
    `);
  } else {
    db.exec(`
      DELETE FROM projects WHERE workspace='hld';
      DELETE FROM workspaces WHERE id='hld';
      UPDATE settings SET options=json_set(options,'$.destination','personal')
        WHERE json_extract(options,'$.destination')='hld';
    `);
  }
  db.exec("UPDATE settings SET revision=revision+1");
}

export function transaction<T>(db: Database, action: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = action();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}
export const backupsDir = join(home, "backups");
export async function snapshot(db: Database, dir = backupsDir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const name = `kestrel-${new Date().toISOString().replaceAll(":", "-")}.sqlite`;
  const path = join(dir, name);
  // A failed or interrupted copy never takes a snapshot name, so retention can't count it.
  const partial = join(dir, `.${name}.partial`);
  try {
    if (db instanceof DatabaseSync) await backup(db, partial);
    // SQLite3MC inherits the active encryption key for VACUUM INTO.
    else db.prepare("VACUUM INTO ?").run(partial);
    renameSync(partial, path);
  } catch (error) {
    rmSync(partial, { force: true });
    throw error;
  }
  return path;
}

type Example = [string, Draft["status"], Draft["priority"], string, Draft["assignee"], string];
function seed(db: Database) {
  const rows: Example[] = [
    [
      "Build the MCP issue sync adapter",
      "In progress",
      "High",
      "Feature",
      "AI",
      "Share issue state between the local tracker and connected coding agents. Refresh active views when a tool writes to SQLite.",
    ],
    [
      "Refresh the homepage navigation",
      "In progress",
      "Medium",
      "Design",
      "Me",
      "Review the mobile menu, keyboard focus and active page states.",
    ],
    [
      "Fix intermittent CI timeouts",
      "In progress",
      "Urgent",
      "Bug",
      "Me",
      "Capture a failing run and identify which step exceeds the job timeout.",
    ],
    [
      "Add keyboard shortcuts to issue views",
      "In review",
      "Medium",
      "Feature",
      "Me",
      "Support quick create, search and closing the current panel. Verify shortcuts while editing text.",
    ],
    [
      "Update brand colour tokens",
      "In review",
      "Low",
      "Design",
      "AI",
      "Group shared colours by role and verify contrast across light backgrounds.",
    ],
    [
      "Link Git branches to issue IDs",
      "Todo",
      "High",
      "Feature",
      "AI",
      "Match branch names and commit subjects to issue keys, including lowercase keys.",
    ],
    [
      "Fix layout shift on the contact page",
      "Todo",
      "High",
      "Bug",
      "Me",
      "Reserve space for the form and check the layout on a narrow screen.",
    ],
    [
      "Automate nightly database backups",
      "Todo",
      "Medium",
      "Infrastructure",
      "Unassigned",
      "Define retention and test a restore before scheduling backups.",
    ],
    [
      "Write the local setup guide",
      "Todo",
      "Low",
      "Docs",
      "Unassigned",
      "Document installation, local storage, agent setup and recovery.",
    ],
    [
      "Review dependency update policy",
      "Backlog",
      "Medium",
      "Infrastructure",
      "Unassigned",
      "Decide which updates require manual review.",
    ],
    [
      "Audit accessibility across landing pages",
      "Backlog",
      "Low",
      "Design",
      "Me",
      "Start with headings, focus indicators and form labels.",
    ],
    [
      "Support saved issue filters",
      "Backlog",
      "None",
      "Feature",
      "Unassigned",
      "Let people pin common combinations of filters for each workspace.",
    ],
    [
      "Document the deployment checklist",
      "Done",
      "Medium",
      "Docs",
      "Me",
      "List the checks to perform before releasing a new version.",
    ],
    [
      "Resolve broken footer links",
      "Done",
      "Low",
      "Bug",
      "Me",
      "Verify all internal links in the site footer.",
    ],
  ];
  const time = new Date().toISOString();
  const project = "PER";
  for (const [title, status, priority, label, assignee, description] of rows) {
    const key = allocate(db, project);
    db.prepare(`INSERT INTO issues(key,project,title,description,status,priority,assignee,labels,example,created,updated)
      VALUES(?,?,?,?,?,?,?,?,1,?,?)`).run(
      key,
      project,
      title,
      description,
      status,
      priority,
      assignee,
      JSON.stringify([label]),
      time,
      time,
    );
    db.prepare(
      "INSERT INTO events(key,actor,kind,body,time) VALUES(?,'Kestrel','created','Created this example issue',?)",
    ).run(key, time);
  }
}
export function allocate(db: Database, project: string) {
  const row = db
    .prepare("UPDATE projects SET next=next+1 WHERE key=? RETURNING next-1 AS num")
    .get(project);
  if (!row) throw new Error("Missing project");
  return `${project}-${row.num}`;
}
