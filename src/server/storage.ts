import { existsSync, mkdirSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { join, resolve } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import type { Draft } from "../shared/model";

const installed = join(homedir(), "Library", "Application Support", "Kestrel");
const useInstalled =
  process.env.KESTREL_DEV === "1" &&
  process.env.KESTREL_HOME === ".local/dev" &&
  existsSync(join(installed, ".installed-by-kestrel"));
export const home = resolve(useInstalled ? installed : process.env.KESTREL_HOME || installed);
export const databaseFile = join(home, "kestrel.sqlite");

export function openDatabase(path = databaseFile) {
  if (path === databaseFile) mkdirSync(home, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path);
  db.exec(
    "PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL",
  );
  const { user_version } = db.prepare("PRAGMA user_version").get() ?? {};
  if (user_version !== 5) {
    db.exec("PRAGMA foreign_keys=OFF");
    transaction(db, () => {
      const current = Number(db.prepare("PRAGMA user_version").get()?.user_version);
      if (current > 5) throw new Error("Update Kestrel before opening this database");
      if (current === 0) {
        db.exec(`
        CREATE TABLE settings (id INTEGER PRIMARY KEY CHECK(id=1), name TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1) STRICT;
        CREATE TABLE projects (
          key TEXT PRIMARY KEY, workspace TEXT NOT NULL CHECK(workspace IN ('personal','hld')),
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
          process.env.KESTREL_NAME?.trim() || userInfo().username,
        );
        const insert = db.prepare(
          "INSERT INTO projects(key,workspace,name,icon,path) VALUES(?,?,?,?,?)",
        );
        insert.run("KES", "hld", "Kestrel", "kestrel", process.env.KESTREL_REPO || null);
        insert.run("WEB", "hld", "HLD Web", "globe", null);
        insert.run("INF", "hld", "Infrastructure", "layers", null);
        insert.run("PER", "personal", "Personal", "box", null);
        if (process.env.KESTREL_EXAMPLES !== "0") seed(db);
      }
      if (current < 2) {
        db.exec(`
          CREATE TABLE workspaces(id TEXT PRIMARY KEY,name TEXT COLLATE NOCASE UNIQUE NOT NULL,logo TEXT) STRICT;
          INSERT INTO workspaces VALUES ('hld','HLD',NULL),('personal','Personal',NULL);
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
          JSON.stringify({
            autoConnect: process.env.KESTREL_AUTO === "1",
            github: process.env.KESTREL_GITHUB === "1",
            roots: process.env.KESTREL_CODE_ROOT ? [process.env.KESTREL_CODE_ROOT] : undefined,
          }),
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
    });
    db.exec("PRAGMA foreign_keys=ON");
  }
  return db;
}

export function transaction<T>(db: DatabaseSync, action: () => T): T {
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
export async function snapshot(db: DatabaseSync) {
  const dir = join(home, "backups");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, `kestrel-${new Date().toISOString().replaceAll(":", "-")}.sqlite`);
  await backup(db, path);
  return path;
}

type Example = [string, string, Draft["status"], Draft["priority"], string, Draft["assignee"], string];
function seed(db: DatabaseSync) {
  const rows: Example[] = [
    [
      "KES",
      "Build the MCP issue sync adapter",
      "In progress",
      "High",
      "Feature",
      "AI",
      "Share issue state between the local tracker and connected coding agents. Refresh active views when a tool writes to SQLite.",
    ],
    [
      "WEB",
      "Refresh the homepage navigation",
      "In progress",
      "Medium",
      "Design",
      "Me",
      "Review the mobile menu, keyboard focus and active page states.",
    ],
    [
      "INF",
      "Fix intermittent CI timeouts",
      "In progress",
      "Urgent",
      "Bug",
      "Me",
      "Capture a failing run and identify which step exceeds the job timeout.",
    ],
    [
      "KES",
      "Add keyboard shortcuts to issue views",
      "In review",
      "Medium",
      "Feature",
      "Me",
      "Support quick create, search and closing the current panel. Verify shortcuts while editing text.",
    ],
    [
      "WEB",
      "Update brand colour tokens",
      "In review",
      "Low",
      "Design",
      "AI",
      "Group shared colours by role and verify contrast across light backgrounds.",
    ],
    [
      "KES",
      "Link Git branches to issue IDs",
      "Todo",
      "High",
      "Feature",
      "AI",
      "Match branch names and commit subjects to issue keys, including lowercase keys.",
    ],
    [
      "WEB",
      "Fix layout shift on the contact page",
      "Todo",
      "High",
      "Bug",
      "Me",
      "Reserve space for the form and check the layout on a narrow screen.",
    ],
    [
      "INF",
      "Automate nightly database backups",
      "Todo",
      "Medium",
      "Infrastructure",
      "Unassigned",
      "Define retention and test a restore before scheduling backups.",
    ],
    [
      "KES",
      "Write the local setup guide",
      "Todo",
      "Low",
      "Docs",
      "Unassigned",
      "Document installation, local storage, agent setup and recovery.",
    ],
    [
      "INF",
      "Review dependency update policy",
      "Backlog",
      "Medium",
      "Infrastructure",
      "Unassigned",
      "Decide which updates require manual review.",
    ],
    [
      "WEB",
      "Audit accessibility across landing pages",
      "Backlog",
      "Low",
      "Design",
      "Me",
      "Start with headings, focus indicators and form labels.",
    ],
    [
      "KES",
      "Support saved issue filters",
      "Backlog",
      "None",
      "Feature",
      "Unassigned",
      "Let people pin common combinations of filters for each workspace.",
    ],
    [
      "INF",
      "Document the deployment checklist",
      "Done",
      "Medium",
      "Docs",
      "Me",
      "List the checks to perform before releasing a new version.",
    ],
    [
      "WEB",
      "Resolve broken footer links",
      "Done",
      "Low",
      "Bug",
      "Me",
      "Verify all internal links in the site footer.",
    ],
  ];
  const time = new Date().toISOString();
  for (const [project, title, status, priority, label, assignee, description] of rows) {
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
export function allocate(db: DatabaseSync, project: string) {
  const row = db
    .prepare("UPDATE projects SET next=next+1 WHERE key=? RETURNING next-1 AS num")
    .get(project);
  if (!row) throw new Error("Missing project");
  return `${project}-${row.num}`;
}
